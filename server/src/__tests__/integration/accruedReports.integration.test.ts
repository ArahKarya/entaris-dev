/**
 * Reports with the month-end accrual (step 12, lane L13; plan sections 1.4 and 1.5). Rollback transaction,
 * fiscal years 2702 and 2703, 100 bags of 60.000 delivered on 20 November and sold at 90.000 with 11% VAT:
 * - J3, J4 and J9 by month: an item has its revenue and its cost in the month of delivery, and the revenue of
 *   the item report is the movement of the revenue account;
 * - a month before the accrual starts keeps the rule of before, and the report names the first accrued month;
 * - a voided pair does not count, the pair that replaced it does;
 * - the VAT of a rest that is not charged is an origin of its own in the check against the COGS account;
 * - Piutang Belum Ditagih and Uang Jaminan Proyek are current assets, their cash is operating;
 * - balance sheet, profit and loss, cash flow and aging agree at every month end;
 * - the daily report shows the accrual beside the Invoices of the day;
 * - the dashboard list counts what is left to bill.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import dashboardRouter from '../../routes/dashboard';
import reportsRouter from '../../routes/reports';
import operationalRouter from '../../routes/reports/operational';
import { closeDeliveryRestInTx } from '../../services/deliveryClose';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { runMonthAccrual } from '../../services/revenueAccrual';
import { submitSalesReturnInTx } from '../../services/salesReturnSubmit';
import { systemAccounts } from '../../services/systemAccounts';
import { addDays, businessMonthRange } from '../../utils/businessDate';
import { inAccrualWorld, monthFigures, pricedNote, setToday, type AccrualWorld } from '../helpers/accrualWorld';
import { assertReportsAgree, postReportJournal } from '../helpers/reportFixture';
import { invoiceDelivery } from '../helpers/salesFlowFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2702;
const [NOV, DEC, JAN] = [`${Y}-11`, `${Y}-12`, `${Y + 1}-01`];
const MONTHS = [NOV, DEC, JAN];

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});

const inWorld = (fn: (tx: Tx, w: AccrualWorld) => Promise<void>, opts?: Parameters<typeof inAccrualWorld>[4]) => inAccrualWorld(prisma, state, Y, fn, opts);
const bill = (tx: Tx, w: AccrualWorld, day: string, note: { items: { id: string; quantity: unknown }[] }, qty: number) =>
  invoiceDelivery(tx, w, day, note as never, { rate: 90_000, taxPct: 11, qty });
/** Every month that is over on `day` is accrued, as the daily job does. */
async function goTo(w: AccrualWorld, day: string) {
  setToday(day);
  for (const month of MONTHS) await runMonthAccrual(txPrismaProxy(state), month, { actorId: w.userId });
}
const lastDay = (month: string) => { const [y, m] = month.split('-').map(Number) as [number, number]; return businessMonthRange(y, m).lastDay; };

async function get(router: Parameters<typeof callRoute>[0], path: string, query: Record<string, string> = {}) {
  const res = await callRoute(router, 'get', path, { query });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}
const hpp = (month: string) => get(operationalRouter, '/hpp', { startDate: `${month}-01`, endDate: lastDay(month) });
const itemOf = (body: { items: Array<Record<string, unknown>> }, w: AccrualWorld) => body.items.find((i) => i.itemId === w.item.id);
/** Quantity, revenue and cost of the item per month. */
const byMonth = async (w: AccrualWorld) => Promise.all(MONTHS.map(async (month) => {
  const row = itemOf(await hpp(month), w);
  return row ? [row.totalQty, row.totalRevenue, row.totalCogs] : null;
}));
/** The item report against the revenue and COGS accounts, month by month. */
async function expectLedger(tx: Tx, w: AccrualWorld) {
  for (const month of MONTHS) {
    const [report, ledger] = [await hpp(month), await monthFigures(tx, w, month)];
    expect([month, report.summary.totalRevenue, report.glCheck.reportCogs]).toEqual([month, ledger.revenue, ledger.cogs]);
    expect(report.glCheck.salesDifference).toBe(0);
  }
}

d('item margin by month', () => {
  it('J3: 60 billed in November and 40 in December, revenue 9.000.000 and cost 6.000.000 both in November', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await bill(tx, w, `${NOV}-25`, note, 60);
    await goTo(w, `${DEC}-05`);
    await bill(tx, w, `${DEC}-05`, note, 40);
    await goTo(w, `${Y + 1}-01-05`);
    expect(await byMonth(w)).toEqual([[100, 9_000_000, 6_000_000], [0, 0, 0], null]);
    const november = await hpp(NOV);
    expect(itemOf(november, w)).toMatchObject({ salesRevenue: 5_400_000, accruedRevenue: 3_600_000, soldQty: 60, accruedQty: 40, grossMargin: 3_000_000, marginPct: 33.3 });
    expect(november.summary).toMatchObject({ totalRevenue: 9_000_000, accruedRevenue: 3_600_000 });
    expect(itemOf(await hpp(DEC), w)).toMatchObject({ salesRevenue: 3_600_000, accruedRevenue: -3_600_000, soldQty: 40, accruedQty: -40 });
    const sku = await get(operationalRouter, '/profitability-per-sku', { startDate: `${NOV}-01`, endDate: `${NOV}-30` });
    expect(itemOf(sku, w)).toMatchObject({ totalQty: 100, totalRevenue: 9_000_000, accruedRevenue: 3_600_000, postedCogs: 6_000_000, materialCogs: 6_000_000, loadedMargin: 3_000_000 });
    await expectLedger(tx, w);
  }));

  it('J4: not billed before January, December is empty and the item is not listed', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await goTo(w, `${Y + 1}-01-05`);
    expect((await byMonth(w)).slice(0, 2)).toEqual([[100, 9_000_000, 6_000_000], null]);
    await bill(tx, w, `${Y + 1}-01-05`, note, 100);
    expect(await byMonth(w)).toEqual([[100, 9_000_000, 6_000_000], null, [0, 0, 0]]);
    await expectLedger(tx, w);
  }));

  it('J9: 10 returned before billing take their revenue and their cost off December', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await goTo(w, `${DEC}-03`);
    await submitSalesReturnInTx(tx, {
      deliveryOrderId: note.id, date: `${DEC}-03`, items: [{ deliveryOrderItemId: note.items[0].id, quantity: 10, restock: true, warehouseId: w.warehouseA.id }],
    } as never, w.userId);
    await goTo(w, `${Y + 1}-01-05`);
    expect((await byMonth(w)).slice(0, 2)).toEqual([[100, 9_000_000, 6_000_000], [-10, -900_000, -600_000]]);
    await expectLedger(tx, w);
  }));

  it('a month before the start keeps the rule of before, and the report names the first accrued month', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await goTo(w, `${DEC}-05`);
    await bill(tx, w, `${DEC}-05`, note, 100);
    expect((await byMonth(w)).slice(0, 2)).toEqual([[0, 0, 6_000_000], [100, 9_000_000, 0]]);
    expect((await hpp(NOV)).meta).toMatchObject({ accrualFrom: `${DEC}-01` });
    await tx.companySettings.updateMany({ data: { deliveryAccrualFrom: null } });
    expect((await hpp(NOV)).meta.accrualFrom).toBeNull();
  }, { from: `${DEC}-01` }));

  it('a voided pair does not count, one that replaced it does', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await goTo(w, `${DEC}-05`);
    await bill(tx, w, `${NOV}-28`, note, 30);
    expect(await tx.deliveryAccrual.count({ where: { deliveryOrderId: note.id, status: 'Voided' } })).toBe(1);
    expect(itemOf(await hpp(NOV), w)).toMatchObject({ accruedRevenue: 6_300_000, accruedQty: 70, totalRevenue: 9_000_000 });
    await expectLedger(tx, w);
  }));

  it('the VAT of a rest that is not charged is an origin of its own on the COGS account', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 40);
    await goTo(w, `${DEC}-10`);
    await closeDeliveryRestInTx(tx, { deliveryOrderId: note.id, kind: 'NOT_CHARGED', reason: 'kesepakatan dengan Customer', day: `${DEC}-10` }, w.userId);
    const { glCheck } = await hpp(DEC);
    expect(glCheck).toMatchObject({ difference: 396_000, salesDifference: 0, sources: [{ source: 'DeliveryRestVat', amount: 396_000 }] });
  }));
});

d('financial reports with the accrual', () => {
  /** The world's Piutang Belum Ditagih on the seeded account, whose group the chart of accounts decides. */
  async function onSeededAccounts(tx: Tx) {
    const seeded = await tx.account.findUniqueOrThrow({ where: { accountNumber: '1.2.6' } });
    await tx.systemAccountMapping.updateMany({ where: { role: 'UNBILLED_RECEIVABLE' }, data: { accountId: seeded.id } });
    systemAccounts.invalidateCache();
    return { unbilled: seeded, guarantee: await tx.account.findUniqueOrThrow({ where: { accountNumber: '1.8' } }) };
  }
  interface Node { accountId?: string; balance: number; children: Node[] }
  const find = (nodes: readonly Node[], id: string): Node | undefined => nodes.flatMap((n) => [n, ...n.children]).find((n) => n.accountId === id)
    ?? nodes.map((n) => find(n.children, id)).find(Boolean);

  it('1.2.6 and 1.8 are current assets and operating cash, and the reports agree at every month end', () => inWorld(async (tx, w) => {
    const { unbilled, guarantee } = await onSeededAccounts(tx);
    const [cash] = await systemAccounts.getCashAccountIds(tx);
    const operating = async () => (await get(reportsRouter, '/cash-flow', { startDate: `${NOV}-01`, endDate: `${NOV}-30` })).operating as number;
    const before = await operating();
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await bill(tx, w, `${NOV}-25`, note, 60);
    await postReportJournal(tx, w as never, {
      at: `${NOV}-26`, sourceType: 'SYSTEM_DOC', accountRule: DOCUMENT_RULE,
      lines: [{ accountId: guarantee.id, debit: 50_000_000 }, { accountId: cash!, credit: 50_000_000 }],
    });
    await goTo(w, `${Y + 1}-01-05`);

    const sheet = await get(reportsRouter, '/balance-sheet', { date: `${NOV}-30` });
    const current = sheet.groups.find((g: { key: string }) => g.key === 'CURRENT_ASSET');
    const nodes = current.accounts as Node[];
    expect(find(nodes, unbilled.id)?.balance).toBe(3_996_000);
    expect(find(nodes, guarantee.id)?.balance).toBeGreaterThanOrEqual(50_000_000);
    expect(await operating() - before).toBe(-50_000_000);

    for (const month of [NOV, DEC]) await assertReportsAgree(tx, { day: lastDay(month), fyStart: `${Y}-01-01`, agingParties: [w.customer.id] });
    const pl = await get(reportsRouter, '/profit-loss', { startDate: `${NOV}-01`, endDate: `${NOV}-30` });
    const ledger = await monthFigures(tx, w, NOV);
    expect([pl.totalRevenue, pl.totalExpense, pl.netProfit]).toEqual([ledger.revenue, ledger.cogs, 3_000_000]);
    expect([ledger.revenue, ledger.cogs]).toEqual([9_000_000, 6_000_000]);
  }));

  it('the daily report shows the accrual of the day beside the Invoices', () => inWorld(async (tx, w) => {
    const note = await pricedNote(tx, w, `${NOV}-20`, 100);
    await bill(tx, w, `${NOV}-30`, note, 60);
    await goTo(w, `${DEC}-05`);
    const sales = async (date: string) => (await get(operationalRouter, '/daily', { date })).sales.summary;
    expect(await sales(`${NOV}-30`)).toMatchObject({ totalRevenue: 5_400_000, accruedRevenue: 3_600_000 });
    expect(await sales(`${DEC}-01`)).toMatchObject({ totalRevenue: 0, accruedRevenue: -3_600_000 });
    expect(await sales(addDays(`${DEC}-01`, 1))).toMatchObject({ totalRevenue: 0, accruedRevenue: 0 });
  }));
});

d('dashboard: Surat Jalan to bill', () => {
  it('counts what is left of a partly billed note and leaves out what is never billed or waits for a decision', () => inWorld(async (tx, w) => {
    const pending = async () => ((await get(dashboardRouter, '/pending-do')) as Array<{ id: string; totalQty: number; itemCount: number; ageDays: number }>);
    const [partly, billed, sample] = [await pricedNote(tx, w, `${NOV}-20`, 100), await pricedNote(tx, w, `${NOV}-20`, 10), await pricedNote(tx, w, `${NOV}-20`, 5)];
    await tx.deliveryOrder.update({ where: { id: sample.id }, data: { noteType: 'SAMPLE', billingStatus: 'NotBillable' } });
    await bill(tx, w, `${NOV}-25`, partly, 60);
    await bill(tx, w, `${NOV}-25`, billed, 10);
    // An old note partly billed by an Invoice that posted the cost of its own lines: its rest waits for the
    // transition decision, and the Invoice form does not offer it either.
    const undecided = await pricedNote(tx, w, `${NOV}-20`, 20);
    await bill(tx, w, `${NOV}-25`, undecided, 5);
    await tx.deliveryOrder.update({ where: { id: undecided.id }, data: { costPostedBy: 'INVOICE', cogsJournalId: null } });
    setToday(`${DEC}-05`);
    const rows = (await pending()).filter((r) => [partly.id, billed.id, sample.id, undecided.id].includes(r.id));
    expect(rows).toMatchObject([{ id: partly.id, totalQty: 40, itemCount: 1, ageDays: 15 }]);
    await bill(tx, w, `${DEC}-05`, partly, 40);
    expect((await pending()).some((r) => r.id === partly.id)).toBe(false);
  }));
});
