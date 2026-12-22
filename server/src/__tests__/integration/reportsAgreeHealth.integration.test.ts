/**
 * Integration test: the reports-agree health checks (PR-9.X1, PRD successMetrics #5;
 * services/reports/reportsAgree.ts, routes/health/reportChecks.ts).
 *
 * Fixture year 2423 (unique to this file), cut-over 1 January, business day "today" pinned to 30 June.
 * Everything runs in a rollback transaction built by paymentFlowFixture, through the real services.
 * The comparisons read the whole ledger up to today, so every figure is a delta against the same
 * comparison read right after the world is built; other data in the database does not matter.
 * - green on a clean fixture: a sales invoice, a Receive, a purchase invoice and a Pay move the P/L
 *   and cash figures, never a difference; the fixture parties show in no aging or outstanding check;
 *   GET /health-check lists the three checks;
 * - red when a stored outstanding is changed through SQL: the invoice is listed with stored, rebuilt
 *   and the difference, on both sides;
 * - red when a receivable ledger row without a party is added: the aging's row without a party
 *   carries it as a difference, the report comparisons stay equal;
 * - red when a close journal touches revenue and cash: P/L of the year differs from the balance
 *   sheet's current-year profit and the cash flow no longer adds up (open question #2 keeps the
 *   close off the P/L accounts, so a sound ledger never shows this); assertReportsAgree fails too;
 * - stored outstanding with a Receive and a Pay dated after today is no finding, and an invoice dated
 *   after today whose stored outstanding is changed through SQL is listed;
 * - red when revenue accounts sit under an expense or asset group: the P/L figure is the one the
 *   report shows (equal to GET /reports/profit-loss), so it differs from the current-year profit.
 * Every test ends with assertReportsAgree (rejecting in the close-journal case) and assertArApClean
 * on the parties left clean.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import healthCheckRouter from '../../routes/healthCheck';
import reportsRouter from '../../routes/reports';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { postJournal } from '../../services/ledger/postJournal';
import { manualJournalRule } from '../../services/ledger/accountGuard';
import {
  compareAgingToGl, compareReports, type AgingGlComparison, type ReportComparison, type ReportComparisonKey,
} from '../../services/reports/reportsAgree';
import {
  AGING_STORED_OUTSTANDING_CHECK, AGING_VS_GL_CHECK, REPORTS_AGREE_CHECK, agingStoredOutstandingCheck, agingVsGlCheck, reportsAgreeCheck,
} from '../../routes/health/reportChecks';
import {
  assertArApClean, createPaymentFlowWorld, pay, purchaseInvoice, receive, salesInvoice, type PaymentFlowWorld,
} from '../helpers/paymentFlowFixture';
import { assertReportsAgree, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2423;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;
const TODAY = day('06-30');
const FY_START = day('01-01');
const m = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v).toFixed(2);
const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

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

/** What the comparisons read before the fixture posts. */
interface Baseline {
  reports: Record<ReportComparisonKey, ReportComparison>;
  aging: AgingGlComparison[];
}

const byKey = (rows: readonly ReportComparison[]) =>
  Object.fromEntries(rows.map((r) => [r.key, r])) as Record<ReportComparisonKey, ReportComparison>;

async function baseline(tx: Tx): Promise<Baseline> {
  return { reports: byKey(await compareReports(tx, TODAY)), aging: await compareAgingToGl(tx, TODAY) };
}

/** Change of each comparison since the baseline: value, counterpart and difference. */
async function reportDeltas(tx: Tx, before: Baseline) {
  const now = byKey(await compareReports(tx, TODAY));
  const delta = (k: ReportComparisonKey) => ({
    value: m(now[k].value.sub(before.reports[k].value)),
    counterpart: m(now[k].counterpart.sub(before.reports[k].counterpart)),
    difference: m(now[k].difference.sub(before.reports[k].difference)),
  });
  return { balanceSheet: delta('balanceSheet'), profitLoss: delta('profitLoss'), cashFlow: delta('cashFlow'), cashFlowClosing: delta('cashFlowClosing') };
}

const noParty = (sides: readonly AgingGlComparison[], side: AgingGlComparison['side']) =>
  sides.find((s) => s.side === side)?.parties.find((p) => p.partyId === null)?.difference ?? new Prisma.Decimal(0);

/** `fn` returns the parties left clean (default all four). */
async function inRollback(fn: (tx: Tx, w: PaymentFlowWorld, before: Baseline) => Promise<string[] | void>, agree = true) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(`${TODAY}T05:00:00Z`));
      try {
        await setCutoverDay(tx, FY_START);
        const w = await createPaymentFlowWorld(tx, Y);
        const before = await baseline(tx);
        const clean = (await fn(tx, w, before)) ?? [w.customerA.id, w.customerB.id, w.supplierA.id, w.supplierB.id];
        await assertArApClean(tx, clean);
        if (agree) await assertReportsAgree(tx, { day: TODAY, fyStart: FY_START, agingParties: clean });
      } finally {
        vi.useRealTimers();
        state.tx = null;
        invalidatePermissionCache();
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout: 300_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const ZERO_DELTA = { value: '0.00', counterpart: '0.00', difference: '0.00' };

d('reports-agree health checks (PR-9.X1)', () => {
  it('green on a clean fixture: figures move, differences do not; GET /health-check lists the checks', async () => {
    await inRollback(async (tx, w, before) => {
      const startCheck = await reportsAgreeCheck(tx, TODAY);
      await salesInvoice(tx, w, { day: day('02-10'), amount: 10 * JT });
      await receive(tx, w, { day: day('03-01'), amount: 4 * JT });
      await purchaseInvoice(tx, w, { day: day('02-12'), amount: 6 * JT });
      await pay(tx, w, { day: day('03-05'), amount: 2 * JT });

      expect(await reportDeltas(tx, before)).toEqual({
        balanceSheet: { value: m(10 * JT - 4 * JT + 4 * JT - 2 * JT), counterpart: m(10 * JT - 4 * JT + 4 * JT - 2 * JT), difference: '0.00' },
        profitLoss: { value: m(4 * JT), counterpart: m(4 * JT), difference: '0.00' },
        cashFlow: { value: m(2 * JT), counterpart: m(2 * JT), difference: '0.00' },
        cashFlowClosing: { value: m(2 * JT), counterpart: m(2 * JT), difference: '0.00' },
      });
      const aging = await compareAgingToGl(tx, TODAY);
      for (const side of aging) {
        const was = before.aging.find((s) => s.side === side.side)!;
        expect(m(side.difference), side.side).toBe(m(was.difference));
        const listed = side.parties.map((p) => p.partyId);
        expect(listed).not.toContain(w.customerA.id);
        expect(listed).not.toContain(w.supplierA.id);
      }
      const receivable = aging.find((s) => s.side === 'RECEIVABLE')!;
      const payable = aging.find((s) => s.side === 'PAYABLE')!;
      expect(m(receivable.gl.sub(before.aging[0].gl))).toBe(m(6 * JT));
      expect(m(payable.gl.sub(before.aging[1].gl))).toBe(m(4 * JT));

      const stored = await agingStoredOutstandingCheck(tx, TODAY, { partyIds: [w.customerA.id, w.supplierA.id] });
      expect(stored).toMatchObject({ name: AGING_STORED_OUTSTANDING_CHECK, status: 'ok', count: 0, details: [], fixable: false });
      // The fixture adds no finding: the check's status is the one the database had before.
      const reports = await reportsAgreeCheck(tx, TODAY);
      expect({ status: reports.status, count: reports.count }).toEqual({ status: startCheck.status, count: startCheck.count });

      const res = await callRoute(healthCheckRouter, 'get', '/');
      expect(res.status).toBe(200);
      const names = (res.body.data.checks as Array<{ name: string; fixable: boolean }>).filter((c) =>
        [REPORTS_AGREE_CHECK, AGING_VS_GL_CHECK, AGING_STORED_OUTSTANDING_CHECK].includes(c.name));
      expect(names.map((c) => [c.name, c.fixable])).toEqual([
        [REPORTS_AGREE_CHECK, false], [AGING_VS_GL_CHECK, false], [AGING_STORED_OUTSTANDING_CHECK, false],
      ]);
    });
  }, 300_000);

  it('red when a stored outstanding is changed through SQL: the invoice is listed on its side', async () => {
    await inRollback(async (tx, w, before) => {
      const si = await salesInvoice(tx, w, { day: day('04-01'), amount: 5 * JT, partyId: w.customerB.id });
      const pi = await purchaseInvoice(tx, w, { day: day('04-02'), amount: 3 * JT, partyId: w.supplierB.id });
      const scope = { partyIds: [w.customerB.id, w.supplierB.id] };
      expect((await agingStoredOutstandingCheck(tx, TODAY, scope)).status).toBe('ok');

      await tx.$executeRaw`UPDATE sales_invoices SET outstanding = outstanding - 1000000 WHERE id = ${si.id}`;
      await tx.$executeRaw`UPDATE purchase_invoices SET outstanding = outstanding + 250000 WHERE id = ${pi.id}`;
      const check = await agingStoredOutstandingCheck(tx, TODAY, scope);
      expect(check).toMatchObject({ name: AGING_STORED_OUTSTANDING_CHECK, status: 'warning', count: 2, fixable: false });
      expect(check.details).toEqual([
        { side: 'receivable', invoice_number: si.invoiceNumber, party_name: w.customerB.name, stored: 4 * JT, rebuilt: 5 * JT, difference: -1 * JT },
        { side: 'payable', invoice_number: pi.invoiceNumber, party_name: w.supplierB.name, stored: 3_250_000, rebuilt: 3 * JT, difference: 250_000 },
      ]);
      // The aging rebuilds from the documents, so it still equals the GL; the reports do not move.
      expect(await reportDeltas(tx, before)).toMatchObject({ balanceSheet: { difference: '0.00' }, profitLoss: { difference: '0.00' } });
      const unchanged = await compareAgingToGl(tx, TODAY);
      expect(unchanged.map((s) => m(s.difference))).toEqual(before.aging.map((s) => m(s.difference)));
      return [w.customerA.id, w.supplierA.id];
    });
  }, 300_000);

  it('red when a receivable ledger row without a party is added: the aging row without a party differs', async () => {
    await inRollback(async (tx, w, before) => {
      const ar = await systemAccounts.getAccount('AR');
      const amount = m(700_000);
      await postJournal(tx, {
        date: new Date(`${day('03-07')}T10:00:00.000+07:00`), narration: `IT-RA tanpa mitra ${tag()}`,
        lines: [
          { accountId: ar.id, partyId: null, debit: amount, credit: '0.00' },
          { accountId: w.accounts.rounding.id, partyId: null, debit: '0.00', credit: amount },
        ],
        sourceType: 'MANUAL', createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
      });

      const aging = await compareAgingToGl(tx, TODAY);
      const receivable = aging.find((s) => s.side === 'RECEIVABLE')!;
      const was = before.aging.find((s) => s.side === 'RECEIVABLE')!;
      expect(m(receivable.difference.sub(was.difference))).toBe(amount);
      expect(m(noParty(aging, 'RECEIVABLE').sub(noParty(before.aging, 'RECEIVABLE')))).toBe(amount);
      const check = await agingVsGlCheck(tx, TODAY);
      expect(check).toMatchObject({ name: AGING_VS_GL_CHECK, status: 'warning', fixable: false });
      expect(check.count).toBeGreaterThan(0);
      expect(await reportDeltas(tx, before)).toEqual({
        balanceSheet: { value: amount, counterpart: amount, difference: '0.00' },
        profitLoss: { value: m(700_000), counterpart: m(700_000), difference: '0.00' },
        cashFlow: ZERO_DELTA,
        cashFlowClosing: ZERO_DELTA,
      });
    });
  }, 300_000);

  it('red when a close journal touches revenue and cash: P/L and cash flow disagree with the balance sheet', async () => {
    await inRollback(async (tx, w, before) => {
      const revenue = await tx.account.create({
        data: { name: `IT-RA Pendapatan ${tag()}`, accountNumber: `IT-RA-REV-${tag()}`, accountType: 'REVENUE', rootType: 'REVENUE' },
      });
      await postJournal(tx, {
        date: new Date(`${day('04-01')}T10:00:00.000+07:00`), narration: `IT-RA tutup buku ${tag()}`,
        lines: [
          { accountId: w.accounts.cash.id, partyId: null, debit: m(JT), credit: '0.00' },
          { accountId: revenue.id, partyId: null, debit: '0.00', credit: m(JT) },
        ],
        sourceType: 'FY_CLOSE', createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
      });

      // P/L counts every journal (+1 jt), the current-year profit leaves the close out; the cash flow
      // has no flow for it while the closing cash holds it.
      expect(await reportDeltas(tx, before)).toEqual({
        balanceSheet: { value: m(JT), counterpart: m(JT), difference: '0.00' },
        profitLoss: { value: m(JT), counterpart: '0.00', difference: m(JT) },
        cashFlow: { value: '0.00', counterpart: m(JT), difference: m(-JT) },
        cashFlowClosing: { value: m(JT), counterpart: m(JT), difference: '0.00' },
      });
      const check = await reportsAgreeCheck(tx, TODAY);
      expect(check).toMatchObject({ name: REPORTS_AGREE_CHECK, status: 'error', fixable: false });
      const keys = (check.details as Array<{ comparison: string }>).map((r) => r.comparison);
      expect(keys).toEqual(expect.arrayContaining(['profitLoss', 'cashFlow']));
      expect(keys).not.toContain('balanceSheet');
      await expect(assertReportsAgree(tx, { day: TODAY, fyStart: FY_START })).rejects.toThrow(/net profit .* differs from the balance sheet current-year profit/);
    }, false);
  }, 300_000);

  it('stored outstanding: a settlement dated after today is no finding, an invoice dated after today is checked', async () => {
    await inRollback(async (tx, w) => {
      const scope = { partyIds: [w.customerB.id, w.supplierB.id] };
      await salesInvoice(tx, w, { day: day('06-20'), amount: 10 * JT, partyId: w.customerB.id });
      await receive(tx, w, { day: day('07-05'), amount: 10 * JT, partyId: w.customerB.id });
      await purchaseInvoice(tx, w, { day: day('06-25'), amount: 3 * JT, partyId: w.supplierB.id });
      await pay(tx, w, { day: day('07-03'), amount: 3 * JT, partyId: w.supplierB.id });
      // Stored outstanding is 0 on both: the rebuild counts the payments dated after today too.
      expect(await agingStoredOutstandingCheck(tx, TODAY, scope)).toMatchObject({ status: 'ok', count: 0, details: [] });

      const later = await salesInvoice(tx, w, { day: day('07-10'), amount: 5 * JT, partyId: w.customerB.id });
      expect((await agingStoredOutstandingCheck(tx, TODAY, scope)).status).toBe('ok');
      await tx.$executeRaw`UPDATE sales_invoices SET outstanding = 4000000 WHERE id = ${later.id}`;
      const check = await agingStoredOutstandingCheck(tx, TODAY, scope);
      expect(check).toMatchObject({ status: 'warning', count: 1 });
      expect(check.details).toEqual([
        { side: 'receivable', invoice_number: later.invoiceNumber, party_name: w.customerB.name, stored: 4 * JT, rebuilt: 5 * JT, difference: -1 * JT },
      ]);
      return [w.customerA.id, w.supplierA.id, w.supplierB.id];
    });
  }, 300_000);

  it('red when revenue accounts sit under a parent of another root type: the P/L report places them by its hierarchy', async () => {
    await inRollback(async (tx, w, before) => {
      const account = (rootType: 'REVENUE' | 'EXPENSE' | 'ASSET', parentId: string | null, isGroup = false) => tx.account.create({
        data: { name: `IT-RA ${rootType} ${tag()}`, accountNumber: `IT-RA-${rootType}-${tag()}`, accountType: rootType, rootType, isGroup, parentId },
      });
      const underExpense = await account('REVENUE', (await account('EXPENSE', null, true)).id);
      const underAsset = await account('REVENUE', (await account('ASSET', null, true)).id);
      const plRoute = async () => new Prisma.Decimal((await callRoute(reportsRouter, 'get', '/profit-loss', {
        query: { startDate: FY_START, endDate: TODAY },
      })).body.netProfit);
      const routeBefore = await plRoute();
      await postJournal(tx, {
        date: new Date(`${day('03-01')}T10:00:00.000+07:00`), narration: `IT-RA akun salah induk ${tag()}`,
        lines: [
          { accountId: w.accounts.cash.id, partyId: null, debit: m(1.5 * JT), credit: '0.00' },
          { accountId: underExpense.id, partyId: null, debit: '0.00', credit: m(JT) },
          { accountId: underAsset.id, partyId: null, debit: '0.00', credit: m(0.5 * JT) },
        ],
        sourceType: 'MANUAL', createdBy: w.userId, accountRule: manualJournalRule(true), partyRule: 'off',
      });

      // The report adds the revenue under the expense group to the expenses (−1 jt) and never reaches
      // the one under the asset group; the balance sheet's current-year profit counts both (+1.5 jt).
      const deltas = await reportDeltas(tx, before);
      expect(deltas.profitLoss).toEqual({ value: m(-JT), counterpart: m(1.5 * JT), difference: m(-2.5 * JT) });
      expect(m((await plRoute()).sub(routeBefore))).toBe(deltas.profitLoss.value);
      const check = await reportsAgreeCheck(tx, TODAY);
      expect(check).toMatchObject({ name: REPORTS_AGREE_CHECK, status: 'error' });
      expect((check.details as Array<{ comparison: string }>).map((r) => r.comparison)).toContain('profitLoss');
      await expect(assertReportsAgree(tx, { day: TODAY, fyStart: FY_START })).rejects.toThrow(/net profit/);
    }, false);
  }, 300_000);
});
