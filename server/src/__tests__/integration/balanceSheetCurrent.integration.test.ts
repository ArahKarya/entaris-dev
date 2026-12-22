/**
 * Integration test: balance sheet with current and non-current groups (E2-R22, SAK EP; PR-9.G3),
 * fixture year 2408.
 *
 * Everything runs in a rollback transaction through GET /reports/balance-sheet on the report fixture
 * leaves (reportFixture, each with its own report group) plus accounts made here: a non-current
 * group (machine and its accumulated depreciation inherit it), a current group holding a direct
 * posting and a non-current child (the 1.2.3 case), a long-term loan, an account without any group,
 * and two equity leaves standing in for CURRENT_PROFIT / RETAINED_EARNINGS (systemAccounts stubbed).
 * Group totals are compared as the difference before/after the fixture, never absolutely:
 * - current and non-current assets and liabilities are separate, an unclassified account gets its own
 *   group and meta.unclassified, and the groups of a side add up to its legacy total;
 * - characterization: the legacy fields (trees, totals, meta) equal the earlier implementation's own
 *   ledger aggregates (kept below as legacyBalanceSheet) on several days, a close journal included;
 * - an impossible calendar day (2408-04-31) answers 400 REPORT_DAY_INVALID;
 * - volume: 5,000 ledger rows give the same group sums as the rows themselves.
 * Every test ends with assertReportsAgree.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { Prisma, PrismaClient, type RootType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import reportsRouter from '../../routes/reports';
import { systemAccounts } from '../../services/systemAccounts';
import { closeJournalIds } from '../../services/ledger/closeJournals';
import { compareAccountNumber } from '../../utils/accountSort';
import { businessDayRange, businessToday, startOfBusinessDay } from '../../utils/businessDate';
import { fiscalYearOn, fiscalYearRange } from '../../utils/periodGuard';
import { assembleEquity, assembleSection, type BalanceSheetResult, type BsGroup, type BsGroupKey, type BsNode } from '../../services/reports/balanceSheet';
import { assertReportsAgree, createReportWorld, postReportJournal, postVolume, type ReportWorld } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2408;
const JT = 1_000_000;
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

afterEach(() => {
  vi.restoreAllMocks();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface Extra {
  fixedGroup: string; machine: string; accDep: string;
  currentGroup: string; ownerReceivable: string;
  longLoan: string; suspense: string;
  currentProfit: string; retained: string;
}

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

async function account(tx: Tx, label: string, rootType: RootType, data: Partial<Prisma.AccountUncheckedCreateInput> = {}): Promise<string> {
  const a = await tx.account.create({ data: { name: `IT-BSC ${label}`, accountNumber: `IT-BSC-${label}-${tag()}`, accountType: rootType, rootType, ...data } });
  return a.id;
}

/** Accounts made here; CURRENT_PROFIT / RETAINED_EARNINGS mapped to two fixture equity leaves. */
async function extraAccounts(tx: Tx): Promise<Extra> {
  const fixedGroup = await account(tx, 'ASET-TETAP', 'ASSET', { isGroup: true, reportGroup: 'NON_CURRENT_ASSET', cashFlowCategory: 'INVESTING' });
  // The current group is a leaf while it takes a direct posting, then becomes a group (legacy data).
  const currentGroup = await account(tx, 'PIUTANG-LAIN', 'ASSET', { reportGroup: 'CURRENT_ASSET', cashFlowCategory: 'OPERATING' });
  const x: Extra = {
    fixedGroup,
    machine: await account(tx, 'MESIN', 'ASSET', { parentId: fixedGroup }),
    accDep: await account(tx, 'AKUM-PENYUSUTAN', 'ASSET', { parentId: fixedGroup }),
    currentGroup,
    ownerReceivable: await account(tx, 'PIUTANG-OWNER', 'ASSET', { reportGroup: 'NON_CURRENT_ASSET' }),
    longLoan: await account(tx, 'PINJAMAN-BANK', 'LIABILITY', { reportGroup: 'NON_CURRENT_LIABILITY', cashFlowCategory: 'FINANCING' }),
    suspense: await account(tx, 'SUSPENSE', 'ASSET'),
    currentProfit: await account(tx, 'LABA-BERJALAN', 'EQUITY', { reportGroup: 'EQUITY' }),
    retained: await account(tx, 'LABA-DITAHAN', 'EQUITY', { reportGroup: 'EQUITY' }),
  };
  const original = systemAccounts.getAccounts.bind(systemAccounts);
  vi.spyOn(systemAccounts, 'getAccounts').mockImplementation(async (role) => {
    if (role === 'CURRENT_PROFIT') return [{ id: x.currentProfit, accountNumber: 'IT-BSC-CP', name: 'IT-BSC CP' }] as never;
    if (role === 'RETAINED_EARNINGS') return [{ id: x.retained, accountNumber: 'IT-BSC-RE', name: 'IT-BSC RE' }] as never;
    return original(role);
  });
  return x;
}

async function inRollback(fn: (tx: Tx, w: ReportWorld, x: Extra) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createReportWorld(tx, Y);
        const x = await extraAccounts(tx);
        await fn(tx, w, x);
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

async function sheet(date: string): Promise<BalanceSheetResult> {
  const r = await callRoute(reportsRouter, 'get', '/balance-sheet', { query: { date } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as BalanceSheetResult;
}

const cents = (n: number) => Math.round(n * 100) / 100;
const groupTotals = (bs: BalanceSheetResult): Partial<Record<BsGroupKey, number>> =>
  Object.fromEntries(bs.groups.map((g) => [g.key, g.total]));

/** Per-group difference after - before, rounded to cents (a group missing on one side counts 0). */
function delta(after: BalanceSheetResult, before: BalanceSheetResult): Partial<Record<BsGroupKey, number>> {
  const a = groupTotals(after);
  const b = groupTotals(before);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as BsGroupKey[]);
  return Object.fromEntries([...keys].map((k) => [k, cents((a[k] ?? 0) - (b[k] ?? 0))]).filter(([, v]) => v !== 0));
}

function findIn(nodes: readonly BsNode[], id: string): BsNode | undefined {
  for (const n of nodes) {
    if (n.id === id) return n;
    const inner = findIn(n.children, id);
    if (inner) return inner;
  }
  return undefined;
}
const group = (bs: BalanceSheetResult, key: BsGroupKey): BsGroup | undefined => bs.groups.find((g) => g.key === key);
const sideTotal = (bs: BalanceSheetResult, section: 'ASSET' | 'LIABILITY') =>
  cents(bs.groups.filter((g) => g.section === section).reduce((s, g) => s + g.total, 0));

/** Assets 1,490 jt (current 1,045, non-current 440, unclassified 5), liabilities 360 jt (60 + 300). */
async function books(tx: Tx, w: ReportWorld, x: Extra) {
  const { cash, receivable, payable, capital, revenue, expense } = w.accounts;
  const post = (at: string, debit: string, credit: string, amount: number, sourceType?: 'OPENING' | 'FY_CLOSE') =>
    postReportJournal(tx, w, { at, sourceType, lines: [{ accountId: debit, debit: amount * JT }, { accountId: credit, credit: amount * JT }] });
  await post(`${Y}-01-02`, cash.id, capital.id, 1000, 'OPENING');
  await post(`${Y}-01-15`, x.currentGroup, cash.id, 7);
  await tx.account.update({ where: { id: x.currentGroup }, data: { isGroup: true } });
  await tx.account.update({ where: { id: x.ownerReceivable }, data: { parentId: x.currentGroup } });
  await post(`${Y}-02-10`, x.machine, cash.id, 400);
  await post(`${Y}-02-11`, x.ownerReceivable, cash.id, 50);
  await post(`${Y}-03-01`, cash.id, x.longLoan, 300);
  await post(`${Y}-03-05`, receivable.id, revenue.id, 200);
  await post(`${Y}-03-06`, expense.id, payable.id, 60);
  await post(`${Y}-03-31`, expense.id, x.accDep, 10);
  await post(`${Y}-04-01`, x.suspense, cash.id, 5);
}

/**
 * The balance sheet's figures as computed before PR-9.G3 (its own ledger aggregates), fed to the same
 * assemble functions: the characterization reference for the move onto ledgerQueries.
 */
async function legacyBalanceSheet(db: Tx, day: string) {
  const lt = businessDayRange(day).lt;
  const BS: RootType[] = ['ASSET', 'LIABILITY', 'EQUITY'];
  const PL: RootType[] = ['REVENUE', 'EXPENSE'];
  const [fy, closeIds, cp, re] = await Promise.all([
    fiscalYearOn(db, startOfBusinessDay(day)), closeJournalIds(db),
    systemAccounts.getAccounts('CURRENT_PROFIT'), systemAccounts.getAccounts('RETAINED_EARNINGS'),
  ]);
  const from = fy ? fiscalYearRange(fy).gte : startOfBusinessDay(`${day.slice(0, 4)}-01-01`);
  const cpId = cp[0]?.id ?? null;
  const profit = (a: { _sum: { debit: Prisma.Decimal | null; credit: Prisma.Decimal | null } } | null) =>
    a ? new Prisma.Decimal(a._sum.credit ?? 0).sub(a._sum.debit ?? 0) : new Prisma.Decimal(0);
  const closeOnCp = (date: Prisma.DateTimeFilter) => (cpId && closeIds.length > 0
    ? db.accountingLedgerEntry.aggregate({ where: { isCancelled: false, date, accountId: cpId, referenceId: { in: closeIds } }, _sum: { debit: true, credit: true } })
    : null);
  const [accounts, perAccount, plAll, current, closing, closingInYear] = await Promise.all([
    // Same database order as the report: the fixture's non-numeric account numbers have no other one.
    db.account.findMany({ where: { rootType: { in: BS } }, orderBy: { accountNumber: 'asc' }, select: { id: true, name: true, accountNumber: true, isGroup: true, parentId: true, rootType: true } }),
    db.accountingLedgerEntry.groupBy({ by: ['accountId'], where: { isCancelled: false, date: { lt }, account: { rootType: { in: BS } } }, _sum: { debit: true, credit: true } }),
    db.accountingLedgerEntry.aggregate({ where: { isCancelled: false, date: { lt }, account: { rootType: { in: PL } } }, _sum: { debit: true, credit: true } }),
    db.accountingLedgerEntry.aggregate({
      where: { isCancelled: false, date: { gte: from, lt }, account: { rootType: { in: PL } }, ...(closeIds.length > 0 ? { referenceId: { notIn: closeIds } } : {}) },
      _sum: { debit: true, credit: true },
    }),
    closeOnCp({ lt }),
    closeOnCp({ gte: from, lt }),
  ]);
  accounts.sort((a, b) => compareAccountNumber(a.accountNumber, b.accountNumber));
  const rootOf = new Map(accounts.map((a) => [a.id, a.rootType]));
  const own = new Map(perAccount.map((r) => {
    const debit = new Prisma.Decimal(r._sum.debit ?? 0);
    const credit = new Prisma.Decimal(r._sum.credit ?? 0);
    return [r.accountId, rootOf.get(r.accountId) === 'ASSET' ? debit.sub(credit) : credit.sub(debit)];
  }));
  const assets = assembleSection(accounts, own, 'ASSET');
  const liabilities = assembleSection(accounts, own, 'LIABILITY');
  const equity = assembleEquity({
    accounts, own, plAll: profit(plAll), currentProfit: profit(current), closingOnCurrentProfit: profit(closing),
    closingInYear: profit(closingInYear), currentProfitAccountId: cpId, retainedEarningsAccountId: re[0]?.id ?? null,
  });
  const total = (nodes: BsNode[]) => nodes.reduce((s, n) => s.add(n.balance), new Prisma.Decimal(0)).toNumber();
  return { assets, liabilities, equity, totalAssets: total(assets), totalLiabilities: total(liabilities), totalEquity: total(equity) };
}

d('balance sheet current and non-current groups (year 2408)', () => {
  it('separates current and non-current assets and liabilities; the groups add up to the side totals', async () => {
    await inRollback(async (tx, w, x) => {
      const day = `${Y}-04-30`;
      const before = await sheet(day);
      await books(tx, w, x);
      const after = await sheet(day);

      expect(delta(after, before)).toEqual({
        CURRENT_ASSET: 1045 * JT, NON_CURRENT_ASSET: 440 * JT, UNCLASSIFIED_ASSET: 5 * JT,
        CURRENT_LIABILITY: 60 * JT, NON_CURRENT_LIABILITY: 300 * JT,
      });
      expect(cents(after.totalAssets - before.totalAssets)).toBe(1490 * JT);
      expect(sideTotal(after, 'ASSET')).toBe(cents(after.totalAssets));
      expect(sideTotal(after, 'LIABILITY')).toBe(cents(after.totalLiabilities));
      expect(after.groups.map((g) => g.key).slice(0, 2)).toEqual(['CURRENT_ASSET', 'NON_CURRENT_ASSET']);

      // Inherited: machine and depreciation under their non-current group (400 - 10).
      const fixed = findIn(group(after, 'NON_CURRENT_ASSET')!.accounts, x.fixedGroup)!;
      expect(fixed.balance).toBe(390 * JT);
      expect(fixed.children.map((c) => [c.id, c.balance])).toEqual(expect.arrayContaining([[x.machine, 400 * JT], [x.accDep, -10 * JT]]));
      // The 1.2.3 case: the owner receivable is non-current, its current parent keeps its direct posting.
      expect(findIn(group(after, 'NON_CURRENT_ASSET')!.accounts, x.ownerReceivable)?.balance).toBe(50 * JT);
      const current = findIn(group(after, 'CURRENT_ASSET')!.accounts, x.currentGroup)!;
      expect(current).toMatchObject({ balance: 7 * JT, children: [] });
      expect(findIn(group(after, 'CURRENT_ASSET')!.accounts, x.ownerReceivable)).toBeUndefined();
      expect(findIn(group(after, 'CURRENT_ASSET')!.accounts, w.accounts.cash.id)?.balance).toBe(838 * JT);
      expect(findIn(group(after, 'NON_CURRENT_LIABILITY')!.accounts, x.longLoan)?.balance).toBe(300 * JT);
      // The legacy tree still nests the owner receivable under its parent: 7 + 50.
      expect(findIn(after.assets, x.currentGroup)?.balance).toBe(57 * JT);

      // No report group anywhere up the chain: unclassified group and meta list.
      expect(findIn(group(after, 'UNCLASSIFIED_ASSET')!.accounts, x.suspense)?.balance).toBe(5 * JT);
      const stray = await tx.account.findUniqueOrThrow({ where: { id: x.suspense } });
      expect(after.meta.unclassified).toContainEqual({ id: x.suspense, accountNumber: stray.accountNumber, name: stray.name, rootType: 'ASSET', balance: 5 * JT, reason: 'noGroup' });
    });
  });

  it('characterization: legacy fields equal the earlier own aggregates, a close journal included', async () => {
    await inRollback(async (tx, w, x) => {
      await books(tx, w, x);
      await postReportJournal(tx, w, {
        at: `${Y}-12-31`, sourceType: 'FY_CLOSE',
        lines: [{ accountId: x.currentProfit, debit: 20 * JT }, { accountId: x.retained, credit: 20 * JT }],
      });
      await postReportJournal(tx, w, {
        at: `${Y}-06-30`, lines: [{ accountId: x.retained, debit: 3 * JT }, { accountId: x.currentProfit, credit: 3 * JT }],
      });
      for (const day of [`${Y}-01-01`, `${Y}-04-30`, `${Y}-12-31`, `${Y + 1}-01-15`, businessToday()]) {
        const legacy = await legacyBalanceSheet(tx, day);
        const now = await sheet(day);
        expect({ assets: now.assets, liabilities: now.liabilities, equity: now.equity, totalAssets: now.totalAssets, totalLiabilities: now.totalLiabilities, totalEquity: now.totalEquity }, day)
          .toEqual(JSON.parse(JSON.stringify(legacy)));
        expect(sideTotal(now, 'ASSET'), day).toBe(cents(now.totalAssets));
        expect(sideTotal(now, 'LIABILITY'), day).toBe(cents(now.totalLiabilities));
      }
      // The year's own close is left out of the parts on its last day (pre-closing view) and counted after it.
      const yearEnd = await sheet(`${Y}-12-31`);
      expect(findIn(yearEnd.equity, 'current-profit')?.balance).toBe(130 * JT);
      const nextYear = await sheet(`${Y + 1}-01-15`);
      expect(findIn(nextYear.equity, 'retained-earnings:retainedAccount')?.balance).toBe(17 * JT);
    });
  });

  it('an impossible calendar day is a 400 REPORT_DAY_INVALID, not a 500', async () => {
    await inRollback(async () => {
      for (const date of [`${Y}-04-31`, `${Y}-02-30`]) {
        const r = await callRoute(reportsRouter, 'get', '/balance-sheet', { query: { date } });
        expect(r.status, date).toBe(400);
        expect(r.body, date).toMatchObject({ code: 'REPORT_DAY_INVALID' });
      }
    });
  });

  it('volume: 5,000 ledger rows sum to the posted totals in their groups', async () => {
    await inRollback(async (tx, w, x) => {
      const day = `${Y}-11-30`;
      const before = await sheet(day);
      const total = await postVolume(tx, w, { firstDay: `${Y}-07-01`, journals: 25, pairs: 100, debitId: x.machine, creditId: x.longLoan });
      expect(await tx.accountingLedgerEntry.count({ where: { accountId: { in: [x.machine, x.longLoan] }, isCancelled: false } })).toBe(5000);
      const after = await sheet(day);
      const posted = total.toNumber();
      expect(delta(after, before)).toEqual({ NON_CURRENT_ASSET: posted, NON_CURRENT_LIABILITY: posted });
      expect(findIn(group(after, 'NON_CURRENT_ASSET')!.accounts, x.machine)?.balance).toBe(posted);
      expect(sideTotal(after, 'ASSET')).toBe(cents(after.totalAssets));
    });
  }, VOLUME_TIMEOUT);
});
