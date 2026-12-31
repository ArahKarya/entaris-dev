/**
 * Integration test: the month-end check (plan step 13 PR-13.M1; services/monthEndCheck.ts, GET
 * /fiscal-years/month-check), fixture years 2615-2616.
 *
 * - Twelve months of a small company, each reconciled and checked: every month is clean, and the year
 *   checklist then has nothing that blocks.
 * - Each kind of open work shows in its own month and not in the one before; everything the year checklist
 *   blocks on is blocked on by one of its months.
 * - Receivable, payable and deposits as of the month end: what February does to January's documents, right
 *   or wrong, leaves January's answer as it was. A past difference that today's balances do not have warns.
 * - Rights and refusals.
 *
 * Rollback transactions with the clock pinned. Open work the database already has is settled or baselined
 * inside them first, so the same assertions hold on a used database and on a fresh one.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import '../../services/closeCheckPlugins';
import fiscalYearsRouter from '../../routes/fiscalYears';
import fixedAssetsRouter from '../../routes/fixedAssets';
import reconciliationRouter from '../../routes/reconciliation';
import { applyDepositInTx, refundDepositInTx } from '../../services/depositSettlement';
import { captureCloseBaseline, type CloseChecklist } from '../../services/fiscalYearClose';
import type { MonthEndCheck } from '../../services/monthEndCheck';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { roleAccountIds } from '../../services/ledger/partyRules';
import { submitDeliveryOrderInTx } from '../../services/deliveryOrderSubmit';
import { setPeriodLockInTx } from '../../services/periodLock';
import { invalidatePermissionCache } from '../../services/permissionService';
import { runDueTemplates } from '../../services/recurringExecute';
import { systemAccounts } from '../../services/systemAccounts';
import { assertLedgerInvariant } from '../helpers/ledgerInvariant';
import { assertArApClean, createPaymentFlowWorld, customerDeposit, pay, purchaseInvoice, receive, salesInvoice } from '../helpers/paymentFlowFixture';
import { setCompanyVat } from '../helpers/purchaseVatFixture';
import { createCapUser } from '../helpers/rbacFixture';
import {
  assertRegistersMatchGl, createRegisterWorld, depositGuarantee, journalTemplate, mapRegisterRole, registerAsset, registerDifferences,
  type RegisterName, type RegisterWorld,
} from '../helpers/registerFixture';
import { assertReportsAgree, bankStatement, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';
import { createSalesFlowWorld, receiveStock } from '../helpers/salesFlowFixture';

const d = process.env.DATABASE_URL ? describe : describe.skip;
const Y = 2615;
const NEXT = Y + 1;
const JT = 1_000_000;
const REGISTERS: readonly RegisterName[] = ['assets', 'guarantees', 'advances'];
const MONTHS = Array.from({ length: 12 }, (_, i) => `${Y}-${String(i + 1).padStart(2, '0')}`);
const y = (md: string) => `${Y}-${md}`;
const next = (md: string) => `${NEXT}-${md}`;
const lastDayOf = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 0)).toISOString().slice(0, 10);
/** The clock at 10:00 WIB on `day`; only Date moves. */
const clockAt = (day: string) => vi.setSystemTime(new Date(`${day}T10:00:00+07:00`));

let prisma: PrismaClient;
let pool: Pool;
beforeAll(() => {
  if (!process.env.DATABASE_URL) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {}

interface World extends RegisterWorld {
  first: FiscalYear;
  actor: { userId: string; role: string };
}

/** What the database holds from before counts as settled: only the fixture's own work is open. */
async function settleExisting(tx: Tx, w: RegisterWorld): Promise<void> {
  await tx.recurringTemplate.updateMany({ where: { isActive: true }, data: { isActive: false } });
  await tx.deliveryOrder.updateMany({ where: { status: 'Submitted', invoiceId: null }, data: { status: 'Draft' } });
  await tx.goodsReceipt.updateMany({ where: { billingStatus: { not: 'Billed' } }, data: { billingStatus: 'Billed' } });
  await tx.inventoryStock.updateMany({ where: { currentStock: { lt: 0 } }, data: { currentStock: 0 } });
  await mapRegisterRole(tx, 'CASH', w.accounts.cash.id);
  await setCompanyVat(tx, Y, { taxStatus: 'NON_PKP' });
}

async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  const reset = () => { invalidatePermissionCache(); systemAccounts.invalidateCache(); };
  vi.useFakeTimers({ toFake: ['Date'] });
  clockAt(y('01-02'));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      reset();
      await tx.fiscalYear.updateMany({ where: { isClosed: false }, data: { isClosed: true } });
      const base = await createRegisterWorld(tx, Y);
      await settleExisting(tx, base);
      for (const [role, label] of [['OPENING_EQUITY', 'EKUITAS-AWAL'], ['CURRENT_PROFIT', 'LABA-BERJALAN'], ['RETAINED_EARNINGS', 'LABA-DITAHAN']] as const) {
        await mapRegisterRole(tx, role, (await leaf(tx, label, 'EQUITY', 'EQUITY', 'FINANCING')).id);
      }
      await setCutoverDay(tx, y('01-01'));
      await setPeriodLockInTx(tx, { lockDate: null, reason: 'Uji cek bulan', userId: base.userId, today: y('01-02') });
      const first = await tx.fiscalYear.findUniqueOrThrow({ where: { id: base.fy.id } });
      await captureCloseBaseline(tx, first, true);
      await fn(tx, { ...base, first, actor: await createCapUser(tx, ['doc.cancel'], { perms: { fixed_assets: 'edit', journal: 'view' } }) });
      throw new RollbackSentinel();
    }, { timeout: 300_000, maxWait: 60_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    vi.useRealTimers();
    reset();
  }
}

const ok = (r: RouteResult): RouteResult => {
  expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  return r;
};
const get = (w: World, query: Record<string, string>, who = w.actor) => callRoute(fiscalYearsRouter, 'get', '/month-check', { ...who, query });
const monthCheck = async (w: World, month: string, check?: string) => ok(await get(w, { month, ...(check && { check }) })).body as MonthEndCheck;
const yearCheck = async (w: World) => ok(await callRoute(fiscalYearsRouter, 'get', '/:id/close-checklist', { ...w.actor, params: { id: w.first.id } })).body as CloseChecklist;
/** The failing checks of a month: [check, counted items]. */
const failing = async (w: World, month: string) => (await monthCheck(w, month)).checks.filter((c) => c.status === 'fail').map((c) => [c.id, c.count]);
/** `<check> <item key>` of everything that blocks. */
const blockers = (list: Pick<CloseChecklist, 'checks'>) => list.checks.filter((c) => c.severity === 'block' && c.status === 'fail')
  .flatMap((c) => c.items.filter((i) => !i.baselined).map((i) => `${c.id} ${i.key}`));

/** A statement of the cash account at its book balance on `day`, every entry matched, completed. */
async function reconcile(tx: Tx, w: World, day: string) {
  const open = await tx.accountingLedgerEntry.findMany({
    where: { accountId: w.accounts.cash.id, isCancelled: false, date: { lt: new Date(`${day}T17:00:00.000Z`) } }, orderBy: { date: 'asc' },
  });
  const matched = new Set((await tx.bankReconciliationItem.findMany({ where: { isMatched: true }, select: { ledgerEntryId: true } })).map((i) => i.ledgerEntryId));
  const entries = open.filter((e) => !matched.has(e.id)).map((e) => ({ id: e.id, amount: e.debit.sub(e.credit).toFixed(2) }));
  const balance = open.reduce((sum, e) => sum + Number(e.debit) - Number(e.credit), 0);
  const { id, itemIds } = await bankStatement(w, { day, balance, lines: entries.map((e) => ({ amount: e.amount })) });
  for (const [i, itemId] of itemIds.entries()) {
    await tx.bankReconciliationItem.update({ where: { id: itemId }, data: { isMatched: true, ledgerEntryId: entries.find((e, at) => at >= i && e.amount === entries[i]!.amount)!.id } });
  }
  ok(await callRoute(reconciliationRouter, 'post', '/:id/complete', { userId: w.userId, params: { id } }));
}

/** The month's run: templates at 02:00 of the last day, then the depreciation of every asset. */
async function runMonth(w: World, month: string) {
  const last = lastDayOf(month);
  clockAt(last);
  await runDueTemplates(w.userId, new Date(`${last}T02:00:00+07:00`));
  ok(await callRoute(fixedAssetsRouter, 'post', '/depreciate-bulk', { ...w.actor, body: { month } }));
}
const capitalIn = (tx: Tx, w: World) => postReportJournal(tx, w, {
  at: y('01-02'), lines: [{ accountId: w.accounts.cash.id, debit: 500 * JT }, { accountId: w.accounts.capital.id, credit: 500 * JT }],
});
/** An amount on an account closed to manual journals that no document explains. */
const stray = (tx: Tx, w: World, accountId: string, amount: number, day: string, partyId?: string) => postReportJournal(tx, w, {
  at: day, accountRule: DOCUMENT_RULE, sourceType: 'SYSTEM_DOC', lines: [{ accountId, debit: amount, partyId }, { accountId: w.accounts.capital.id, credit: amount }],
});

d('twelve clean months', () => {
  it('leave the year checklist nothing to block on', async () => {
    await inWorld(async (tx, w) => {
      const before = new Map<string, Awaited<ReturnType<typeof registerDifferences>>>([[y('12-31'), await registerDifferences(tx, y('12-31'), REGISTERS)]]);
      await capitalIn(tx, w);
      await registerAsset(w, { day: y('01-02'), cost: 24 * JT, months: 24 });
      await journalTemplate(w, { nextRunDay: y('01-31'), amount: 7.5 * JT, dayOfMonth: 31 });
      for (const month of MONTHS) {
        clockAt(`${month}-15`);
        if (month === y('10')) await depositGuarantee(w, { day: y('10-15'), amount: 50 * JT });
        expect(await monthCheck(w, month)).toMatchObject({ ended: false, clean: false });
        await runMonth(w, month);
        await reconcile(tx, w, lastDayOf(month));
        expect(await failing(w, month), month).toEqual([]);
        expect(await monthCheck(w, month)).toMatchObject({ clean: true, blocking: 0, warnings: 0 });
      }
      clockAt(next('01-05'));
      for (const month of MONTHS) expect(await monthCheck(w, month), month).toMatchObject({ clean: true, ended: true });
      const year = await yearCheck(w);
      expect(blockers(year)).toEqual([]);
      expect(year).toMatchObject({ canClose: true, blocking: 0 });
      await assertRegistersMatchGl(tx, y('12-31'), { registers: REGISTERS, before: before.get(y('12-31')) });
      await assertReportsAgree(tx, { day: y('12-31'), fyStart: y('01-01') });
    });
  }, 300_000);
});

d('open work', () => {
  it('shows in its month, not in the one before, and the months together block on all the year does', async () => {
    await inWorld(async (tx, w) => {
      await capitalIn(tx, w);
      await registerAsset(w, { day: y('03-10'), cost: 24 * JT, months: 24 });
      await journalTemplate(w, { nextRunDay: y('05-31'), amount: JT, dayOfMonth: 31 });
      for (const month of ['01', '02', '03', '04'].map(y)) await runMonth(w, month);
      await reconcile(tx, w, y('04-30'));
      clockAt(y('05-20'));
      const april = await monthCheck(w, y('04'));
      expect(april.clean, JSON.stringify(april.checks.filter((c) => c.status === 'fail'))).toBe(true);

      const journal = { narration: 'IT-13M1', fiscalYearId: w.first.id, createdBy: w.userId };
      const draft = await tx.journalEntry.create({ data: { ...journal, entryNumber: `IT-13M1-D-${Date.now()}`, date: new Date(y('05-20')), status: 'Draft' } });
      const { journal: resized } = await postReportJournal(tx, w, { at: y('05-20'), lines: [{ accountId: w.accounts.cash.id, debit: JT }, { accountId: w.accounts.capital.id, credit: JT }] });
      const { journal: lost } = await postReportJournal(tx, w, { at: y('05-21'), lines: [{ accountId: w.accounts.cash.id, debit: JT }, { accountId: w.accounts.capital.id, credit: JT }] });
      await tx.journalEntry.delete({ where: { id: lost.id } });
      await tx.accountingLedgerEntry.updateMany({ where: { referenceId: resized.id, credit: { gt: 0 } }, data: { credit: JT - 5 } });
      await stray(tx, w, w.registers.guarantee.id, 5 * JT, y('05-22'));

      clockAt(y('06-02'));
      expect(await monthCheck(w, y('04'))).toEqual(april);
      expect(await failing(w, y('05'))).toEqual([
        ['drafts-ledger', 1], ['depreciation-unposted', 1], ['ledger-balanced', 1], ['ale-vs-journal', 2], ['guarantee-register', 1],
        ['recurring-backlog', 1], ['cash-unreconciled', 1],
      ]);
      const may = await monthCheck(w, y('05'));
      const itemsOf = (id: string) => may.checks.find((c) => c.id === id)!.items;
      expect(itemsOf('drafts-ledger')).toMatchObject([{ key: `JournalEntry:${draft.id}`, date: y('05-20') }]);
      expect(itemsOf('ale-vs-journal').map((i) => i.key).sort()).toEqual([`${lost.id}@${w.first.id}`, `${resized.id}@${w.first.id}`].sort());
      expect(itemsOf('recurring-backlog')).toMatchObject([{ date: y('05-31') }]);
      expect(itemsOf('cash-unreconciled')).toMatchObject([{ key: `Account:${w.accounts.cash.id}`, date: y('04-30') }]);
      expect(may).toMatchObject({ clean: false, blocking: 5, warnings: 2 });

      // June repeats what is cumulative (a register against the ledger), not what belongs to May.
      expect((await failing(w, y('06'))).map(([id]) => id)).toEqual(['depreciation-unposted', 'guarantee-register', 'recurring-backlog', 'cash-unreconciled']);
      const months = new Set<string>();
      for (const month of MONTHS) for (const key of blockers(await monthCheck(w, month))) months.add(key);
      const year = blockers(await yearCheck(w));
      expect(year.length).toBeGreaterThanOrEqual(5);
      expect(year.filter((key) => !months.has(key))).toEqual([]);
    });
  }, 300_000);

  it('warns about unbilled receipts and deliveries, and stock below zero at the month end', async () => {
    await inWorld(async (tx, w) => {
      const s = await createSalesFlowWorld(tx, NEXT);
      clockAt(y('03-20'));
      await receiveStock(tx, s, { warehouseId: s.warehouseA.id, day: y('02-10'), qty: 4, avg: 1000 });
      const january = await monthCheck(w, y('01'));
      expect(january.checks.filter((c) => c.status === 'fail')).toEqual([]);
      expect(await failing(w, y('02'))).toEqual([['stt-unbilled', 1]]);
      await submitDeliveryOrderInTx(tx, {
        date: y('02-20'), partyId: s.customer.id, allowNegativeStock: true,
        items: [{ inventoryItemId: s.item.id, warehouseId: s.warehouseA.id, itemName: s.item.name, quantity: 7, unit: 'kg', price: 2_000, priceTaxPct: 0 }],
      }, s.userId);
      expect(await failing(w, y('02'))).toEqual([['do-uninvoiced', 1], ['stt-unbilled', 1], ['negative-stock', 1]]);
      const february = await monthCheck(w, y('02'));
      expect(february.checks.find((c) => c.id === 'stt-unbilled')!.items).toMatchObject([{ date: y('02-10'), amount: '4000.00' }]);
      expect(february.checks.find((c) => c.id === 'negative-stock')!.items).toMatchObject([{ key: `InventoryStock:${s.item.id}:${s.warehouseA.id}`, quantity: '-3.000' }]);
      expect(february.blocking).toBe(0);

      await receiveStock(tx, s, { warehouseId: s.warehouseA.id, day: y('03-05'), qty: 10, avg: 1000 });
      expect((await failing(w, y('02'))).map(([id]) => id)).toContain('negative-stock');
      expect((await failing(w, y('03'))).map(([id]) => id)).not.toContain('negative-stock');
      expect(await monthCheck(w, y('01'))).toEqual(january);
      await assertLedgerInvariant(tx, [s.item.id]);
      await assertReportsAgree(tx, { day: y('12-31'), fyStart: y('01-01') });
    });
  }, 300_000);
});

d('party balances as of the month end', () => {
  it('later payments, deposit use and mistakes leave an earlier month as it was', async () => {
    await inWorld(async (tx, w) => {
      const p = await createPaymentFlowWorld(tx, NEXT);
      const parties = [p.customerA.id, p.supplierA.id];
      clockAt(next('03-01'));
      await capitalIn(tx, w);
      const invoice = await salesInvoice(tx, p, { day: y('01-10'), amount: 10 * JT });
      await purchaseInvoice(tx, p, { day: y('01-10'), amount: 6 * JT });
      const { payment: deposit } = await customerDeposit(tx, p, { day: y('01-12'), amount: 5 * JT });
      const january = await monthCheck(w, y('01'));
      expect(january.blocking).toBe(0);

      await receive(tx, p, { day: y('02-05'), amount: 4 * JT });
      await pay(tx, p, { day: y('02-06'), amount: 2 * JT });
      await applyDepositInTx(tx, { side: 'CUSTOMER', depositId: deposit.id, invoiceId: invoice.id, amount: 3 * JT, date: y('02-07'), userId: p.userId });
      await refundDepositInTx(tx, { side: 'CUSTOMER', depositId: deposit.id, amount: JT, date: y('03-08'), cashAccountId: p.accounts.cash.id, userId: p.userId });
      expect(await monthCheck(w, y('01'))).toEqual(january);
      for (const month of [y('02'), y('03')]) expect((await monthCheck(w, month)).blocking, month).toBe(0);
      await assertArApClean(tx, parties);

      const accounts = {
        'ar-subledger': (await roleAccountIds(tx, 'AR'))[0]!, 'ap-subledger': (await roleAccountIds(tx, 'AP'))[0]!, 'customer-deposit-subledger': p.accounts.customerDeposit.id,
      };
      await stray(tx, w, accounts['ar-subledger'], JT, y('02-20'), p.customerA.id);
      await stray(tx, w, accounts['ap-subledger'], 2 * JT, y('02-20'), p.supplierA.id);
      await stray(tx, w, accounts['customer-deposit-subledger'], 3 * JT, y('02-20'), p.customerA.id);
      await stray(tx, w, accounts['ar-subledger'], 4 * JT, y('02-21'));
      expect(await monthCheck(w, y('01'))).toEqual(january);
      const found = (list: Pick<CloseChecklist, 'checks'>) => Object.keys(accounts).flatMap((id) =>
        list.checks.find((c) => c.id === id)!.items.filter((i) => !i.baselined).map((i) => [id, i.key, Number(i.amount) / JT])).sort();
      const expected = [
        ['ap-subledger', `Party:${p.supplierA.id}`, -2], ['ar-subledger', `Party:${p.customerA.id}`, 1],
        ['ar-subledger', `Party:none:${w.first.id}`, 4], ['customer-deposit-subledger', `Party:${p.customerA.id}`, -3],
      ].sort();
      expect(found(await monthCheck(w, y('02')))).toEqual(expected);
      expect(found(await yearCheck(w))).toEqual(expected);
      // A party's difference stays until it is fixed; rows without a party belong to their month.
      expect(found(await monthCheck(w, y('03')))).toEqual(expected.filter(([, key]) => key !== `Party:none:${w.first.id}`));
      await assertReportsAgree(tx, { day: y('12-31'), fyStart: y('01-01') });
    });
  }, 300_000);

  it('an old payment whose allocation rows are gone blocks neither the month nor the year', async () => {
    await inWorld(async (tx, w) => {
      const p = await createPaymentFlowWorld(tx, NEXT);
      clockAt(next('03-01'));
      await salesInvoice(tx, p, { day: y('01-10'), amount: 10 * JT });
      const { payment } = await receive(tx, p, { day: y('01-20'), amount: 10 * JT });
      await tx.$executeRaw`SELECT set_config('entaris.audit_purge', 'on', true)`; // the table refuses a DELETE otherwise
      await tx.paymentAllocation.deleteMany({ where: { paymentId: payment.id } });
      expect((await yearCheck(w)).blocking).toBe(0);
      for (const month of [y('01'), y('06')]) expect((await monthCheck(w, month)).blocking, month).toBe(0);
    });
  }, 300_000);
});

d('a difference only the past has', () => {
  it('warns, and blocks neither the month nor the year', async () => {
    await inWorld(async (tx, w) => {
      const p = await createPaymentFlowWorld(tx, NEXT);
      clockAt(next('03-01'));
      const [ar, ap] = [(await roleAccountIds(tx, 'AR'))[0]!, (await roleAccountIds(tx, 'AP'))[0]!];
      const invoice = await salesInvoice(tx, p, { day: y('03-02'), amount: 10 * JT });
      const bill = await purchaseInvoice(tx, p, { day: y('03-02'), amount: 6 * JT });
      const paid = [(await receive(tx, p, { day: y('03-10'), amount: 10 * JT })).payment, (await pay(tx, p, { day: y('03-10'), amount: 6 * JT })).payment];
      expect(await monthCheck(w, y('03'))).toMatchObject({ blocking: 0 });
      const warnings = (await monthCheck(w, y('03'))).warnings;

      // Refunds of May as they were booked before PR-8.P2: the March allocation row is cut, no row of May.
      await tx.$executeRaw`SELECT set_config('entaris.audit_purge', 'on', true)`; // the table refuses a DELETE otherwise
      for (const [i, left] of [7 * JT, 4 * JT].entries()) {
        const { id: _id, ...row } = await tx.paymentAllocation.findFirstOrThrow({ where: { paymentId: paid[i]!.id } });
        await tx.paymentAllocation.deleteMany({ where: { paymentId: paid[i]!.id } });
        await tx.paymentAllocation.create({ data: { ...row, allocatedAmount: left } });
      }
      await tx.salesInvoice.update({ where: { id: invoice.id }, data: { outstanding: 3 * JT } });
      await tx.purchaseInvoice.update({ where: { id: bill.id }, data: { outstanding: 2 * JT } });
      await stray(tx, w, ar, 3 * JT, y('05-05'), p.customerA.id);
      await postReportJournal(tx, w, {
        at: y('05-05'), accountRule: DOCUMENT_RULE, sourceType: 'SYSTEM_DOC', lines: [{ accountId: w.accounts.capital.id, debit: 2 * JT }, { accountId: ap, credit: 2 * JT, partyId: p.supplierA.id }],
      });
      await assertArApClean(tx, [p.customerA.id, p.supplierA.id]);
      expect((await yearCheck(w)).blocking).toBe(0);

      const check = (list: MonthEndCheck, id: string) => list.checks.find((c) => c.id === id)!;
      const march = await monthCheck(w, y('03'));
      expect(march).toMatchObject({ clean: false, blocking: 0, warnings: warnings + 2 });
      expect(check(march, 'ar-subledger')).toMatchObject({ severity: 'warn', status: 'fail', count: 1, items: [{ key: `Party:${p.customerA.id}`, amount: '-3000000.00', historyOnly: true }] });
      expect(check(march, 'ap-subledger')).toMatchObject({ severity: 'warn', status: 'fail', count: 1, items: [{ key: `Party:${p.supplierA.id}`, amount: '-2000000.00', historyOnly: true }] });
      for (const id of ['ar-subledger', 'ap-subledger']) expect(check(await monthCheck(w, y('05')), id)).toMatchObject({ severity: 'block', status: 'ok' });

      // Beside a difference that is still there the check blocks, that one first and the past one marked.
      await stray(tx, w, ar, JT, y('03-20'), p.customerB.id);
      const both = check(await monthCheck(w, y('03')), 'ar-subledger');
      expect(both).toMatchObject({ severity: 'block', count: 2, items: [{ key: `Party:${p.customerB.id}`, amount: '1000000.00' }, { key: `Party:${p.customerA.id}`, historyOnly: true }] });
      expect(both.items[0]).not.toHaveProperty('historyOnly');
    });
  }, 300_000);
});

d('the route', () => {
  it('needs doc.cancel and journal view, refuses a bad month, and shows one check in full', async () => {
    await inWorld(async (tx, w) => {
      expect((await get(w, { month: y('01') }, await createCapUser(tx, [], { perms: { journal: 'edit', settings: 'edit' } }))).status).toBe(403);
      const warehouse = await createCapUser(tx, ['doc.cancel'], { perms: { delivery_order: 'edit', stock_transfer: 'edit' } });
      for (const check of ['stt-unbilled', 'cash-unreconciled']) expect((await get(w, { month: y('01'), check }, warehouse)).status, check).toBe(403);
      for (const month of ['', y('13'), `${y('01')}-01`, 'Januari']) expect(await get(w, { month }), month).toMatchObject({ status: 400, body: { code: 'MONTH_INVALID' } });
      expect(await get(w, { month: next('01') })).toMatchObject({ status: 400, body: { code: 'FISCAL_YEAR_MISSING' } });
      expect(await get(w, { month: y('01'), check: 'tidak-ada' })).toMatchObject({ status: 400, body: { code: 'MONTH_CHECK_UNKNOWN' } });

      const draft = (i: number) => ({ entryNumber: `IT-13M1-${Date.now()}-${i}`, date: new Date(y('07-10')), narration: 'IT-13M1', status: 'Draft' as const, fiscalYearId: w.first.id, createdBy: w.userId });
      await tx.journalEntry.createMany({ data: Array.from({ length: 12 }, (_, i) => draft(i)) });
      const all = await monthCheck(w, y('07'));
      expect(all.checks[0]).toMatchObject({ id: 'drafts-ledger', severity: 'block', status: 'fail', count: 12 });
      expect(all.checks[0]!.items).toHaveLength(10);
      const one = await monthCheck(w, y('07'), 'drafts-ledger');
      expect(one.checks.map((c) => [c.id, c.items.length])).toEqual([['drafts-ledger', 12]]);
      const other = await monthCheck(w, y('07'), 'negative-stock');
      expect(other).toMatchObject({ clean: false, blocking: 1, checks: [{ id: 'negative-stock', status: 'ok' }] });

      // A year that ends inside the month cuts it; two years in one month are refused.
      await tx.fiscalYear.update({ where: { id: w.first.id }, data: { endDate: new Date(y('07-15')) } });
      expect(await monthCheck(w, y('07'))).toMatchObject({ startDay: y('07-01'), endDay: y('07-15') });
      await tx.fiscalYear.create({ data: { name: `IT-13M1-${Date.now()}`, startDate: new Date(y('07-16')), endDate: new Date(y('12-31')) } });
      expect(await get(w, { month: y('07') })).toMatchObject({ status: 400, body: { code: 'MONTH_SPANS_YEARS' } });
      expect(await monthCheck(w, y('08'))).toMatchObject({ startDay: y('08-01'), endDay: y('08-31') });
    });
  }, 300_000);
});
