/**
 * Integration test: multi-step profit and loss (E2-R22, SAK EP; PR-9.G2), fixture year 2407.
 *
 * Everything runs in a rollback transaction through GET /reports/profit-loss on the report fixture
 * leaves (reportFixture, each with its own report group). Figures are compared as the difference
 * before/after the fixture inside 2407, never as absolute totals:
 * - acceptance E2-R22: sales 1 bn, COGS 800 m, operating expense 100 m, corporate income tax 25 m ->
 *   gross profit 200 m, profit before tax 100 m, net profit 75 m; net profit = the legacy netProfit;
 * - a user account with no report group on itself or a parent lands in "unclassified", still counts
 *   in net profit, and is listed in meta.unclassified; a child without a value inherits its group's;
 * - a reversed or malformed range is 400;
 * - volume: 5,000 ledger rows give the same sums as the rows themselves.
 * Every test ends with assertReportsAgree (P/L from the fiscal-year start = current-year profit).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import reportsRouter from '../../routes/reports';
import { systemAccounts } from '../../services/systemAccounts';
import type { PlLine, PlNode, PlSummary, ProfitLossResult } from '../../services/reports/profitLoss';
import { assertReportsAgree, createReportWorld, postReportJournal, postVolume, type ReportWorld } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2407;
const JT = 1_000_000;
const YEAR = { startDate: `${Y}-01-01`, endDate: `${Y}-12-31` };
/** The volume test posts 5,000 rows through postJournal. */
const VOLUME_TIMEOUT = 300_000;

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

async function inRollback(fn: (tx: Tx, w: ReportWorld) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createReportWorld(tx, Y);
        await fn(tx, w);
        await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: w.fy.startDay });
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: VOLUME_TIMEOUT });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

async function profitLoss(range: Record<string, string> = YEAR): Promise<ProfitLossResult> {
  const res = await callRoute(reportsRouter, 'get', '/profit-loss', { query: range });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ProfitLossResult;
}

/** Per-key difference of two summaries, rounded to cents. */
function delta(after: PlSummary, before: PlSummary): Record<keyof PlSummary, number> {
  const out = {} as Record<keyof PlSummary, number>;
  for (const k of Object.keys(after) as Array<keyof PlSummary>) out[k] = Math.round((after[k] - before[k]) * 100) / 100;
  return out;
}

const sectionNode = (lines: PlLine[], key: string, accountId: string): PlNode | undefined => {
  const line = lines.find((l) => l.type === 'section' && l.key === key);
  const find = (nodes: PlNode[]): PlNode | undefined => {
    for (const n of nodes) {
      if (n.accountId === accountId && n.kind === 'account') return n;
      const inner = find(n.children);
      if (inner) return inner;
    }
    return undefined;
  };
  return line && line.type === 'section' ? find(line.accounts) : undefined;
};

d('profit and loss sections (year 2407)', () => {
  it('acceptance E2-R22: gross profit 200 m, profit before tax 100 m, net profit 75 m', async () => {
    await inRollback(async (tx, w) => {
      const before = await profitLoss();
      const { cash, payable, revenue, cogs, expense, incomeTax } = w.accounts;
      await postReportJournal(tx, w, { at: `${Y}-03-10`, lines: [{ accountId: cash.id, debit: 1000 * JT }, { accountId: revenue.id, credit: 1000 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-03-10`, lines: [{ accountId: cogs.id, debit: 800 * JT }, { accountId: cash.id, credit: 800 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-06-15`, lines: [{ accountId: expense.id, debit: 100 * JT }, { accountId: cash.id, credit: 100 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-12-31`, lines: [{ accountId: incomeTax.id, debit: 25 * JT }, { accountId: payable.id, credit: 25 * JT }] });
      const after = await profitLoss();

      expect(delta(after.summary, before.summary)).toEqual({
        revenue: 1000 * JT, cogs: 800 * JT, grossProfit: 200 * JT, operatingExpense: 100 * JT, operatingProfit: 100 * JT,
        otherIncome: 0, otherExpense: 0, financeCost: 0, unclassified: 0, profitBeforeTax: 100 * JT, incomeTax: 25 * JT, netProfit: 75 * JT,
      });
      // Net profit is the legacy netProfit, and the subtotal lines carry the summary figures.
      expect(after.summary.netProfit).toBeCloseTo(after.netProfit, 2);
      expect(after.netProfit - before.netProfit).toBeCloseTo(75 * JT, 2);
      const sub = (key: string) => after.statement.find((l) => l.type === 'subtotal' && l.key === key);
      expect(sub('GROSS_PROFIT')).toMatchObject({ amount: after.summary.grossProfit });
      expect(sub('PROFIT_BEFORE_TAX')).toMatchObject({ amount: after.summary.profitBeforeTax });
      expect(sub('NET_PROFIT')).toMatchObject({ amount: after.summary.netProfit });
      expect(sectionNode(after.statement, 'COGS', cogs.id)?.balance).toBe(800 * JT);
      expect(sectionNode(after.statement, 'INCOME_TAX', incomeTax.id)?.balance).toBe(25 * JT);
      expect(sectionNode(after.statement, 'OPERATING_EXPENSE', incomeTax.id)).toBeUndefined();

      // A range inside the year: only the March rows.
      const march = await profitLoss({ startDate: `${Y}-03-01`, endDate: `${Y}-03-31` });
      expect(sectionNode(march.statement, 'REVENUE', revenue.id)?.balance).toBe(1000 * JT);
      expect(sectionNode(march.statement, 'OPERATING_EXPENSE', expense.id)).toBeUndefined();
    });
  });

  it('unclassified accounts still count and are listed; a child inherits its group', async () => {
    await inRollback(async (tx, w) => {
      const before = await profitLoss();
      const t = Date.now().toString(36).toUpperCase();
      const stray = await tx.account.create({ data: { name: 'IT-PL Beban Tanpa Kelompok', accountNumber: `IT-PL-X-${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE' } });
      const group = await tx.account.create({
        data: { name: 'IT-PL Beban Keuangan', accountNumber: `IT-PL-G-${t}`, accountType: 'EXPENSE', rootType: 'EXPENSE', isGroup: true, reportGroup: 'FINANCE_COST' },
      });
      const child = await tx.account.create({
        data: { name: 'IT-PL Bunga', accountNumber: `IT-PL-G-${t}.1`, accountType: 'EXPENSE', rootType: 'EXPENSE', parentId: group.id },
      });
      const { cash, revenue } = w.accounts;
      await postReportJournal(tx, w, { at: `${Y}-04-01`, lines: [{ accountId: cash.id, debit: 50 * JT }, { accountId: revenue.id, credit: 50 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-04-02`, lines: [{ accountId: stray.id, debit: 5 * JT }, { accountId: cash.id, credit: 5 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-04-03`, lines: [{ accountId: child.id, debit: 2 * JT }, { accountId: cash.id, credit: 2 * JT }] });
      const after = await profitLoss();

      expect(delta(after.summary, before.summary)).toMatchObject({
        revenue: 50 * JT, financeCost: 2 * JT, unclassified: -5 * JT, profitBeforeTax: 43 * JT, netProfit: 43 * JT,
      });
      expect(after.netProfit - before.netProfit).toBeCloseTo(43 * JT, 2);
      expect(sectionNode(after.statement, 'UNCLASSIFIED_EXPENSE', stray.id)?.balance).toBe(5 * JT);
      expect(after.meta.unclassified).toContainEqual({ id: stray.id, accountNumber: stray.accountNumber, name: stray.name, rootType: 'EXPENSE', balance: 5 * JT });
      const financeGroup = sectionNode(after.statement, 'FINANCE_COST', group.id);
      expect(financeGroup?.children.map((c) => [c.accountId, c.balance])).toEqual([[child.id, 2 * JT]]);
    });
  });

  it('rejects a reversed or malformed range with 400', async () => {
    await inRollback(async () => {
      const reversed = await callRoute(reportsRouter, 'get', '/profit-loss', { query: { startDate: `${Y}-12-31`, endDate: `${Y}-01-01` } });
      expect(reversed.status).toBe(400);
      expect(reversed.body.code).toBe('REPORT_RANGE_INVALID');
      const malformed = await callRoute(reportsRouter, 'get', '/profit-loss', { query: { startDate: `${Y}-02-30` } });
      expect(malformed.status).toBe(400);
    });
  });

  it('volume: 5,000 ledger rows sum to the posted totals', async () => {
    await inRollback(async (tx, w) => {
      const before = await profitLoss();
      const { revenue, expense } = w.accounts;
      const total = await postVolume(tx, w, { firstDay: `${Y}-07-01`, journals: 25, pairs: 100, debitId: expense.id, creditId: revenue.id });
      expect(await tx.accountingLedgerEntry.count({ where: { accountId: { in: [expense.id, revenue.id] }, isCancelled: false } })).toBe(5000);
      const after = await profitLoss();
      const posted = total.toNumber();
      expect(delta(after.summary, before.summary)).toMatchObject({ revenue: posted, operatingExpense: posted, grossProfit: posted, netProfit: 0 });
      expect(sectionNode(after.statement, 'REVENUE', revenue.id)?.balance).toBe(posted);
      expect(sectionNode(after.statement, 'OPERATING_EXPENSE', expense.id)?.balance).toBe(posted);
    });
  }, VOLUME_TIMEOUT);
});
