/**
 * Integration test: dashboard KPIs, ratios, charts and top parties from the ledger (E2-R23, PR-9.D1),
 * fixture year 2415.
 *
 * Everything runs in a rollback transaction through the dashboard routes. Ledger figures are compared
 * as the difference before/after the fixture inside the fixture year, never absolutely:
 * - KPIs read the ledger by system-account role (stubbed onto report fixture leaves): payables are the
 *   AP role only (E2-R23 acceptance: trade payables 200 jt, PPN Keluaran 30 jt, Customer deposit 100 jt
 *   -> 200 jt), balances are taken at the period's last day, nothing is floored at 0;
 * - ratios from the balance sheet groups (acceptance: current assets 600 jt, fixed 1,4 M, current
 *   liabilities 400 jt -> current ratio 1,5), equity with the profit to date; an impossible day is 400;
 * - charts, monthly profit and expense breakdown keep negative months and accounts;
 * - top Customers by DPP less returns in the period (acceptance: invoice DPP 10 jt + PPN, return 5 jt
 *   -> 5 jt), top Suppliers by invoice total less returns, through the real document services;
 * - volume: 5,000 ledger rows give the same figures as the rows themselves.
 * KPI receivables are GL AR (9.A3 is not on this branch). Every test ends with assertReportsAgree;
 * the stock tests also with assertLedgerInvariant (stock from seedStock or the real STT).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { Prisma, PrismaClient, type RootType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/notificationService', () => ({ notifyAdmins: vi.fn(), notifyUsers: vi.fn() }));

import dashboardRouter from '../../routes/dashboard';
import { systemAccounts } from '../../services/systemAccounts';
import { ratiosOf } from '../../services/reports/dashboardFinance';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { submitPurchaseReturnInTx } from '../../services/purchaseReturnSubmit';
import type { ReportGroup } from '../../services/coa/reportAttributes';
import { assertReportsAgree, createReportWorld, postReportJournal, postVolume, type ReportWorld } from '../helpers/reportFixture';
import { createSalesFlowWorld, deliver, invoiceDelivery } from '../helpers/salesFlowFixture';
import { createPurchaseFlowWorld, invoiceReceipt, receiveGoods } from '../helpers/purchaseFlowFixture';
import { seedStock } from '../helpers/inventoryFixture';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2415;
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

/** Runs fn in a rollback transaction the route handlers see, then checks the reports agree for the year. */
async function inRollback<W>(build: (tx: Tx) => Promise<W>, fn: (tx: Tx, w: W) => Promise<void>, timeout = 60_000) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await build(tx);
        await fn(tx, w);
        await assertReportsAgree(tx, { day: `${Y}-12-31`, fyStart: `${Y}-01-01` });
      } finally {
        state.tx = null;
        systemAccounts.invalidateCache();
      }
      throw new RollbackSentinel();
    }, { timeout });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const tag = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();

async function leaf(tx: Tx, label: string, rootType: RootType, reportGroup: ReportGroup | null = null): Promise<string> {
  const a = await tx.account.create({
    data: { name: `IT-DGL ${label}`, accountNumber: `IT-DGL-${label}-${tag()}`, accountType: rootType, rootType, reportGroup },
  });
  return a.id;
}

/** The roles the dashboard reads, mapped onto fixture accounts (any other role as configured). */
function stubRoles(map: Partial<Record<'CASH' | 'AR' | 'AP' | 'VENDOR_DEPOSIT', string>>) {
  const original = systemAccounts.getAccounts.bind(systemAccounts);
  vi.spyOn(systemAccounts, 'getAccounts').mockImplementation(async (role) => {
    const id = map[role as keyof typeof map];
    return id ? [{ id, accountNumber: `IT-DGL-${role}`, name: `IT-DGL ${role}` }] as never : original(role);
  });
}

async function get(path: string, query: Record<string, string>) {
  const r = await callRoute(dashboardRouter, 'get', path, { query });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

const cents = (n: number) => Math.round(n * 100) / 100;

/** Per-field difference after - before of the numeric fields, rounded to cents. */
function delta<T extends Record<string, unknown>>(after: T, before: T, keys: readonly (keyof T)[]): Record<string, number> {
  return Object.fromEntries(keys.map((k) => [k, cents(Number(after[k]) - Number(before[k]))]));
}

const KPI_KEYS = ['cashBalance', 'accountsReceivable', 'accountsPayable', 'vendorDeposit', 'inventoryValue', 'netProfit'] as const;
const MARCH = { startDate: `${Y}-03-01`, endDate: `${Y}-03-31` };

d('dashboard from the ledger (E2-R23)', () => {
  it('KPIs by role: payables are the AP role only, balances at the period end, nothing floored at 0', async () => {
    await inRollback((tx) => createReportWorld(tx, Y), async (tx, w: ReportWorld) => {
      const a = w.accounts;
      const ppnOut = await leaf(tx, 'PPN-KELUARAN', 'LIABILITY', 'CURRENT_LIABILITY');
      const customerDeposit = await leaf(tx, 'UM-CUSTOMER', 'LIABILITY', 'CURRENT_LIABILITY');
      const vendorDeposit = await leaf(tx, 'UM-SUPPLIER', 'ASSET', 'CURRENT_ASSET');
      const inventory = await leaf(tx, 'PERSEDIAAN', 'ASSET', 'CURRENT_ASSET');
      stubRoles({ CASH: a.cash.id, AR: a.receivable.id, AP: a.payable.id, VENDOR_DEPOSIT: vendorDeposit });
      const before = await get('/metrics', MARCH);

      await postReportJournal(tx, w, { at: `${Y}-03-10`, lines: [
        { accountId: a.cash.id, debit: 330 * JT },
        { accountId: a.payable.id, credit: 200 * JT }, { accountId: ppnOut, credit: 30 * JT }, { accountId: customerDeposit, credit: 100 * JT },
      ] });
      await postReportJournal(tx, w, { at: `${Y}-03-11`, lines: [{ accountId: a.receivable.id, debit: 50 * JT }, { accountId: a.revenue.id, credit: 50 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-03-12`, lines: [{ accountId: vendorDeposit, debit: 20 * JT }, { accountId: a.cash.id, credit: 20 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-03-13`, lines: [{ accountId: inventory, debit: 40 * JT }, { accountId: a.capital.id, credit: 40 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-03-14`, lines: [{ accountId: a.expense.id, debit: 70 * JT }, { accountId: a.cash.id, credit: 70 * JT }] });
      // After the period: not in the March balances.
      await postReportJournal(tx, w, { at: `${Y}-04-02`, lines: [{ accountId: a.cash.id, debit: 5 * JT }, { accountId: a.capital.id, credit: 5 * JT }] });
      // The leaf becomes an item's inventory account, so the inventory-vs-GL account set holds it.
      await tx.inventoryItem.create({ data: { code: `DGL-${tag()}`, name: 'IT-DGL item', unit: 'kg', isActive: true, accountId: inventory } });

      const march = await get('/metrics', MARCH);
      expect(march.asOf).toBe(`${Y}-03-31`);
      expect(delta(march, before, KPI_KEYS)).toEqual({
        cashBalance: 240 * JT, accountsReceivable: 50 * JT, accountsPayable: 200 * JT,
        vendorDeposit: 20 * JT, inventoryValue: 40 * JT, netProfit: -20 * JT,
      });

      // Paying 250 jt against 200 jt payable leaves -50 jt, shown as such.
      await postReportJournal(tx, w, { at: `${Y}-03-20`, lines: [{ accountId: a.payable.id, debit: 250 * JT }, { accountId: a.cash.id, credit: 250 * JT }] });
      const overpaid = await get('/metrics', MARCH);
      expect(delta(overpaid, before, ['accountsPayable', 'cashBalance'])).toEqual({ accountsPayable: -50 * JT, cashBalance: -10 * JT });
    });
  });

  it('ratios: current 600 jt, fixed 1,4 M, current liabilities 400 jt -> current ratio 1,5; equity holds the profit to date', async () => {
    await inRollback((tx) => createReportWorld(tx, Y), async (tx, w: ReportWorld) => {
      const a = w.accounts;
      const fixed = await leaf(tx, 'ASET-TETAP', 'ASSET', 'NON_CURRENT_ASSET');
      const day = { date: `${Y}-04-30` };
      const keys = ['currentAssets', 'currentLiabilities', 'totalAssets', 'totalLiabilities', 'totalEquity'] as const;
      const before = await get('/financial-ratios', day);

      await postReportJournal(tx, w, { at: `${Y}-04-10`, lines: [
        { accountId: a.cash.id, debit: 600 * JT }, { accountId: fixed, debit: 1400 * JT },
        { accountId: a.payable.id, credit: 400 * JT }, { accountId: a.capital.id, credit: 1600 * JT },
      ] });
      const after = await get('/financial-ratios', day);
      const moved = delta(after, before, keys);
      expect(moved).toEqual({ currentAssets: 600 * JT, currentLiabilities: 400 * JT, totalAssets: 2000 * JT, totalLiabilities: 400 * JT, totalEquity: 1600 * JT });
      const dec = (n: number) => new Prisma.Decimal(n);
      expect(ratiosOf({
        currentAssets: dec(moved.currentAssets!), currentLiabilities: dec(moved.currentLiabilities!),
        totalAssets: dec(moved.totalAssets!), totalLiabilities: dec(moved.totalLiabilities!), totalEquity: dec(moved.totalEquity!),
      }).currentRatio.toNumber()).toBe(1.5);
      // The response's ratios are those of its own figures.
      const own = ratiosOf({
        currentAssets: dec(after.currentAssets), currentLiabilities: dec(after.currentLiabilities),
        totalAssets: dec(after.totalAssets), totalLiabilities: dec(after.totalLiabilities), totalEquity: dec(after.totalEquity),
      });
      expect([after.currentRatio, after.debtToEquity, after.debtToAsset]).toEqual([own.currentRatio.toNumber(), own.debtToEquity.toNumber(), own.debtToAsset.toNumber()]);

      // Profit to date is equity (no close journal needed).
      await postReportJournal(tx, w, { at: `${Y}-04-15`, lines: [{ accountId: a.cash.id, debit: 100 * JT }, { accountId: a.revenue.id, credit: 100 * JT }] });
      const withProfit = await get('/financial-ratios', day);
      expect(delta(withProfit, before, ['currentAssets', 'totalEquity'])).toEqual({ currentAssets: 700 * JT, totalEquity: 1700 * JT });
      expect(withProfit.asOf).toBe(`${Y}-04-30`);

      const bad = await callRoute(dashboardRouter, 'get', '/financial-ratios', { query: { date: `${Y}-04-31` } });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe('REPORT_DAY_INVALID');
    });
  });

  it('charts, monthly profit and expense breakdown keep negative months and accounts', async () => {
    await inRollback((tx) => createReportWorld(tx, Y), async (tx, w: ReportWorld) => {
      const a = w.accounts;
      const range = { startDate: `${Y}-06-01`, endDate: `${Y}-07-31` };
      const june = { startDate: `${Y}-06-01`, endDate: `${Y}-06-30` };
      const [chartsBefore, profitBefore] = [await get('/charts', range), await get('/monthly-profit', range)];

      // June: revenue taken back and an expense credited (both net negative); July: a loss.
      await postReportJournal(tx, w, { at: `${Y}-06-05`, lines: [{ accountId: a.revenue.id, debit: 5 * JT }, { accountId: a.cash.id, credit: 5 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-06-06`, lines: [{ accountId: a.cash.id, debit: 2 * JT }, { accountId: a.expense.id, credit: 2 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-07-05`, lines: [{ accountId: a.expense.id, debit: 30 * JT }, { accountId: a.cash.id, credit: 30 * JT }] });
      await postReportJournal(tx, w, { at: `${Y}-07-06`, lines: [{ accountId: a.cash.id, debit: 10 * JT }, { accountId: a.revenue.id, credit: 10 * JT }] });

      const charts = await get('/charts', range);
      expect(charts).toHaveLength(2);
      expect(charts.map((m: Record<string, number>, i: number) => delta(m, chartsBefore[i], ['pendapatan', 'beban'])))
        .toEqual([{ pendapatan: -5 * JT, beban: -2 * JT }, { pendapatan: 10 * JT, beban: 30 * JT }]);
      const profit = await get('/monthly-profit', range);
      expect(profit.map((m: Record<string, number>, i: number) => delta(m, profitBefore[i], ['revenue', 'expense', 'profit'])))
        .toEqual([{ revenue: -5 * JT, expense: -2 * JT, profit: -3 * JT }, { revenue: 10 * JT, expense: 30 * JT, profit: -20 * JT }]);

      const breakdown = await get('/expense-breakdown', june);
      expect(breakdown.find((r: { accountId: string }) => r.accountId === a.expense.id)).toMatchObject({ amount: -2 * JT });
    });
  });

  it('top Customers: invoice DPP 10 jt + PPN, return 5 jt -> 5 jt, by the dates of the documents', async () => {
    await inRollback((tx) => createSalesFlowWorld(tx, Y), async (tx, w) => {
      await seedStock(tx, { itemId: w.item.id, warehouseId: w.warehouseA.id, qty: 1_000, avg: 1_000, date: `${Y}-07-01` });
      const doc = await deliver(tx, w, `${Y}-07-10`, [{ qty: 100 }]);
      const invoice = await invoiceDelivery(tx, w, `${Y}-07-10`, doc, { rate: 100_000, taxPct: 11 });
      expect(new Decimal(invoice.grandTotal.toString()).toNumber()).toBe(11.1 * JT);
      const line = await tx.salesInvoiceItem.findFirstOrThrow({ where: { salesInvoiceId: invoice.id } });
      await submitSalesReturnInTx(tx, {
        salesInvoiceId: invoice.id, date: `${Y}-07-20`, items: [{ salesInvoiceItemId: line.id, quantity: 50, restock: true }],
      }, w.userId);
      // August: potongan 0,2 jt and biaya lain 0,1 jt on 1 jt of lines -> DPP 0,9 jt.
      const august = await deliver(tx, w, `${Y}-08-03`, [{ qty: 10 }]);
      await invoiceDelivery(tx, w, `${Y}-08-03`, august, { rate: 100_000, taxPct: 11, potongan: 200_000, biayaLain: 100_000 });

      const rowOf = async (startDate: string, endDate: string) =>
        ((await get('/top-customers', { startDate, endDate })) as Array<{ partyId: string }>).find((r) => r.partyId === w.customer.id);
      expect(await rowOf(`${Y}-07-01`, `${Y}-07-31`)).toMatchObject({ total: 5 * JT, documents: 10 * JT, returns: 5 * JT });
      expect(await rowOf(`${Y}-08-01`, `${Y}-08-31`)).toMatchObject({ total: 0.9 * JT, documents: 0.9 * JT, returns: 0 });
      expect(await rowOf(`${Y}-09-01`, `${Y}-09-30`)).toBeUndefined();

      await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
    });
  });

  it('top Suppliers: invoice 10 jt less a return of 5 jt -> 5 jt in the period', async () => {
    await inRollback((tx) => createPurchaseFlowWorld(tx, Y), async (tx, w) => {
      const stt = await receiveGoods(tx, w, { day: `${Y}-07-05`, lines: [{ qty: 100, lockedUnitCost: 100_000 }] });
      const pi = await invoiceReceipt(tx, w, { day: `${Y}-07-06`, lines: [{ goodsReceiptItemId: stt.lines[0]!.id, qty: 100, rate: 100_000 }] });
      const piLine = await tx.purchaseInvoiceItem.findFirstOrThrow({ where: { purchaseInvoiceId: pi.id } });
      await submitPurchaseReturnInTx(tx, {
        date: `${Y}-07-15`, purchaseInvoiceId: pi.id, items: [{ purchaseInvoiceItemId: piLine.id, quantity: 50 }],
      }, w.userId);

      const rows = (await get('/top-vendors', { startDate: `${Y}-07-01`, endDate: `${Y}-07-31` })) as Array<{ partyId: string }>;
      expect(rows.find((r) => r.partyId === w.supplierA.id)).toMatchObject({ total: 5 * JT, documents: 10 * JT, returns: 5 * JT });
      const june = (await get('/top-vendors', { startDate: `${Y}-06-01`, endDate: `${Y}-06-30` })) as Array<{ partyId: string }>;
      expect(june.find((r) => r.partyId === w.supplierA.id)).toBeUndefined();

      await assertLedgerInvariant(tx, [w.item.id], { warehouses: true });
    });
  });

  it('volume: 5,000 ledger rows give the same KPI, chart and ratio figures as the rows', async () => {
    await inRollback((tx) => createReportWorld(tx, Y), async (tx, w: ReportWorld) => {
      const a = w.accounts;
      stubRoles({ CASH: a.cash.id });
      const range = { startDate: `${Y}-08-01`, endDate: `${Y}-09-30` };
      const ratioDay = { date: `${Y}-09-30` };
      const [metricsBefore, profitBefore, ratiosBefore] = [
        await get('/metrics', range), await get('/monthly-profit', range), await get('/financial-ratios', ratioDay),
      ];

      const total = (await postVolume(tx, w, { firstDay: `${Y}-08-01`, journals: 50, pairs: 50, debitId: a.expense.id, creditId: a.cash.id })).toNumber();
      const rows = await tx.accountingLedgerEntry.count({ where: { accountId: { in: [a.expense.id, a.cash.id] }, isCancelled: false } });
      expect(rows).toBe(5_000);

      const metrics = await get('/metrics', range);
      expect(delta(metrics, metricsBefore, ['cashBalance', 'netProfit'])).toEqual({ cashBalance: cents(-total), netProfit: cents(-total) });
      const profit = await get('/monthly-profit', range);
      const expense = profit.reduce((s: number, m: { expense: number }, i: number) => s + m.expense - profitBefore[i].expense, 0);
      expect(cents(expense)).toBe(cents(total));
      const breakdown = await get('/expense-breakdown', range);
      expect(breakdown.find((r: { accountId: string }) => r.accountId === a.expense.id)).toMatchObject({ amount: cents(total) });
      const ratios = await get('/financial-ratios', ratioDay);
      expect(delta(ratios, ratiosBefore, ['currentAssets', 'totalEquity'])).toEqual({ currentAssets: cents(-total), totalEquity: cents(-total) });
    }, VOLUME_TIMEOUT);
  }, VOLUME_TIMEOUT);
});
