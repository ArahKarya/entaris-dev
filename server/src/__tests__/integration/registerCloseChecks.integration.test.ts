/**
 * Integration test: the step-10 registers in the year-close checklist (plan step 10 PR-10.X1;
 * services/registerCloseChecks.ts), fixture years 2475-2477.
 *
 * - One year through the real routes and services: an asset from the opening balance, one bought and sold,
 *   one kept, twelve months of depreciation, a template on day 31, a guarantee and an advance over the year
 *   end. The checklist is green although January is depreciated and February's disposal is posted; the
 *   year closes, and the registers and the reports agree on both sides of the year end.
 * - 5 jt no register knows blocks, passes once it is in the baseline, blocks again at 6 jt. The baseline
 *   follows a role move, also onto an account another role left before, and a capture over several years
 *   skips the closed ones.
 * - What a cancel leaves behind after a role move does not block, before or after the sweep.
 * - Warnings: a reimbursement spent on 28 December and paid on 5 January; due days without a journal.
 *
 * Rollback transactions with the clock pinned. Earlier fiscal years are closed and other templates switched
 * off inside them, and differences the database already has are baselined first, as a deploy does.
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
import projectGuaranteesRouter from '../../routes/projectGuarantees';
import systemAccountsRouter from '../../routes/systemAccounts';
import { findEmployeeAdvanceDiffs } from '../../services/employeeAdvanceCheck';
import { CLOSE_CHECKLIST_FAILED, captureCloseBaseline, type CloseChecklist } from '../../services/fiscalYearClose';
import { findReimbursePayableDiffs } from '../../services/paymentRequest/reimbursePayableCheck';
import { findGuaranteeRegisterDiffs } from '../../services/guarantees/guaranteeRegisterCheck';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import {
  approvePaymentRequestInTx, cancelPaymentRequestInTx, cancelPaymentRequestPaymentInTx, createPaymentRequestInTx, payPaymentRequestInTx,
} from '../../services/paymentRequestService';
import { postSettlementInTx } from '../../services/paymentRequestSettlementService';
import { setPeriodLockInTx } from '../../services/periodLock';
import { invalidatePermissionCache } from '../../services/permissionService';
import { runDueTemplates } from '../../services/recurringExecute';
import { systemAccounts } from '../../services/systemAccounts';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import {
  attachReceipt,
  assertRegistersMatchGl, createRegisterWorld, depositGuarantee, journalTemplate, mapRegisterRole, paidAdvance, registerAsset, registerDifferences,
  type RegisterName, type RegisterWorld,
} from '../helpers/registerFixture';
import { assertReportsAgree, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2475;
const NEXT = Y + 1;
const JT = 1_000_000;
const REGISTERS: readonly RegisterName[] = ['assets', 'guarantees', 'advances', 'reimbursements'];
const REGISTER_CHECKS = ['fixed-asset-register', 'guarantee-register', 'employee-advance-register', 'reimbursement-payable-register'];
/** The registers of asset accounts, which `stray` debits; the payable has its own tests below. */
const ASSET_SIDE_CHECKS = REGISTER_CHECKS.slice(0, 3);
const NEW_CHECKS = [...REGISTER_CHECKS, 'recurring-backlog', 'expense-cutoff'];
const y = (md: string) => `${Y}-${md}`;
const next = (md: string) => `${NEXT}-${md}`;
const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);
/** The clock at 10:00 WIB on `day`; only Date moves. */
const clockAt = (day: string) => vi.setSystemTime(new Date(`${day}T10:00:00+07:00`));

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  systemAccounts.invalidateCache();
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends RegisterWorld {
  first: FiscalYear;
  second: FiscalYear;
  actor: { userId: string; role: string };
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
      await tx.recurringTemplate.updateMany({ where: { isActive: true }, data: { isActive: false } });
      const base = await createRegisterWorld(tx, Y);
      for (const [role, label] of [['OPENING_EQUITY', 'EKUITAS-AWAL'], ['CURRENT_PROFIT', 'LABA-BERJALAN'], ['RETAINED_EARNINGS', 'LABA-DITAHAN']] as const) {
        await mapRegisterRole(tx, role, (await leaf(tx, label, 'EQUITY', 'EQUITY', 'FINANCING')).id);
      }
      const second = await createFiscalYear(tx, { year: NEXT });
      await createFiscalYear(tx, { year: NEXT + 1 });
      await setCutoverDay(tx, y('01-01'));
      await setPeriodLockInTx(tx, { lockDate: null, reason: 'Uji tutup buku', userId: base.userId, today: y('01-02') });
      const first = await tx.fiscalYear.findUniqueOrThrow({ where: { id: base.fy.id } });
      await captureCloseBaseline(tx, first, true);
      await fn(tx, {
        ...base, first, second,
        actor: await createCapUser(tx, ['doc.cancel', 'journal.control'], { perms: { fixed_assets: 'edit', journal: 'edit' } }),
      });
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

async function checklist(w: World, fy: FiscalYear = w.first): Promise<CloseChecklist> {
  return ok(await callRoute(fiscalYearsRouter, 'get', '/:id/close-checklist', { ...w.actor, params: { id: fy.id } })).body as CloseChecklist;
}
/** The counted items of the failing step-10 checks: [check, day, amount in jt]. */
async function failing(w: World, fy?: FiscalYear) {
  const list = await checklist(w, fy);
  expect(list.checks.map((c) => c.id)).toEqual(expect.arrayContaining(NEW_CHECKS));
  return list.checks.filter((c) => NEW_CHECKS.includes(c.id) && c.status === 'fail')
    .flatMap((c) => c.items.filter((i) => !i.baselined).map((i) => [c.id, i.date ?? null, i.amount === undefined ? null : Number(i.amount) / JT]));
}
const close = (w: World) => callRoute(fiscalYearsRouter, 'post', '/:id/close', { ...w.actor, params: { id: w.first.id } });

const asset = (w: World, path: string, id: string, body: Record<string, unknown>) =>
  callRoute(fixedAssetsRouter, 'post', path, { ...w.actor, params: { id }, body });
const sell = async (w: World, id: string, disposalDate: string, disposalAmount: number) =>
  ok(await asset(w, '/:id/dispose', id, { disposalDate, kind: 'SALE', disposalAmount, proceedsAccountId: w.accounts.cash.id }));
/** The month's run on its last day: the 02:00 job of the templates, then the depreciation of every asset. */
async function monthEnd(w: World, month: string) {
  const [year, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(year!, m!, 0)).toISOString().slice(0, 10);
  clockAt(last);
  await runDueTemplates(w.userId, new Date(`${last}T02:00:00+07:00`));
  expect(ok(await callRoute(fixedAssetsRouter, 'post', '/depreciate-bulk', { ...w.actor, body: { month } })).body).toMatchObject({ skipped: 0 });
}

/** An amount on a register account that its module does not know of. */
const stray = (tx: Tx, w: World, accountId: string, amount: number, day = y('06-01')) => postReportJournal(tx, w, {
  at: day, accountRule: DOCUMENT_RULE, lines: [{ accountId, debit: amount }, { accountId: w.accounts.capital.id, credit: amount }],
});

/** Moves a role together with its balance, through the System Accounts route; to a new leaf by default. */
async function moveRole(tx: Tx, w: World, role: 'PROJECT_GUARANTEE' | 'EMPLOYEE_ADVANCE' | 'EMPLOYEE_REIMBURSE_PAYABLE', toAccountId?: string) {
  const newLeaf = () => (role === 'EMPLOYEE_REIMBURSE_PAYABLE'
    ? leaf(tx, `BARU-${role}`, 'LIABILITY', 'CURRENT_LIABILITY', 'OPERATING')
    : leaf(tx, `BARU-${role}`, 'ASSET', 'CURRENT_ASSET', 'OPERATING'));
  const accountId = toAccountId ?? (await newLeaf()).id;
  ok(await callRoute(systemAccountsRouter, 'put', '/', {
    userId: w.userId, role: 'Admin', body: { mappings: [{ role, accountId }], transferBalance: true, reason: 'Pindah akun register' },
  }));
}

/** A reimbursement of `amount` spent on `spentOn`, approved; the approval steps are not what is tested. */
async function reimbursement(tx: Tx, w: World, spentOn: string, amount: number) {
  const code = `ITX1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const type = await tx.paymentRequestType.create({ data: { code, name: 'IT-X1 Reimburse', kind: 'REIMBURSEMENT', requiresSettlement: false } });
  const [requester, payer] = [await createCapUser(tx, []), await createCapUser(tx, [], { perms: { payment_request: 'edit' } })];
  const { id } = await createPaymentRequestInTx(tx, { id: requester.userId, role: requester.role, isSuperAdmin: false, isFinance: false }, {
    typeId: type.id, payeeKind: 'EMPLOYEE', payeeName: 'IT-X1 Karyawan', purpose: 'IT-X1 reimburse',
    lines: [{ description: 'Bensin', amount, expenseDate: spentOn, expenseAccountId: w.accounts.expense.id }],
  });
  await attachReceipt(tx, id, requester.userId);
  await tx.paymentRequest.update({ where: { id }, data: { status: 'APPROVED' } });
  const finance = { id: payer.userId, role: payer.role, isSuperAdmin: false, isFinance: true };
  return { id, finance, pay: (paymentDate: string) => payPaymentRequestInTx(tx, id, finance, { cashAccountId: w.accounts.cash.id, paymentDate }) };
}

async function assertReports() {
  const tx = state.tx!;
  await assertReportsAgree(tx, { day: y('12-31'), fyStart: y('01-01') });
  await assertReportsAgree(tx, { day: next('12-31'), fyStart: next('01-01') });
}

d('a full year', () => {
  it('is green with the next year already running, closes, and the registers equal the GL on both sides', async () => {
    await inWorld(async (tx, w) => {
      const DAYS = [y('12-31'), next('01-01'), next('02-28')];
      const before = new Map<string, Awaited<ReturnType<typeof registerDifferences>>>();
      for (const day of DAYS) before.set(day, await registerDifferences(tx, day, REGISTERS));

      await postReportJournal(tx, w, { at: y('01-02'), lines: [{ accountId: w.accounts.cash.id, debit: 500 * JT }, { accountId: w.accounts.capital.id, credit: 500 * JT }] });
      ok(await callRoute(fixedAssetsRouter, 'post', '/', { ...w.actor, body: {
        name: 'IT-X1 Mesin lama', category: 'IT-X1', acquisitionDate: `${Y - 1}-01-10`, acquisitionCost: 96 * JT, usefulLifeMonths: 48,
        assetAccountId: w.registers.fixedAsset.id, depreciationAccountId: w.registers.depreciationExpense.id, accumulatedDepAccountId: w.registers.accumulated.id,
        acquisitionSource: 'OPENING', openingAccumulated: 24 * JT, remainingMonths: 36,
      } }));
      const template = await journalTemplate(w, { nextRunDay: y('01-31'), amount: 7.5 * JT, dayOfMonth: 31 });
      for (const month of ['01', '02']) await monthEnd(w, y(month));
      clockAt(y('03-10'));
      const sold = await registerAsset(w, { day: y('03-10'), cost: 24 * JT, months: 24 });
      for (const month of ['03', '04', '05']) await monthEnd(w, y(month));
      clockAt(y('06-05'));
      const kept = await registerAsset(w, { day: y('06-05'), cost: 36 * JT, months: 36 });
      for (const month of ['06', '07', '08', '09']) await monthEnd(w, y(month));
      clockAt(y('10-15'));
      await sell(w, sold.id, y('10-15'), 20 * JT);
      await monthEnd(w, y('10'));
      clockAt(y('11-10'));
      const guarantee = await depositGuarantee(w, { day: y('11-10'), amount: 50 * JT });
      await monthEnd(w, y('11'));
      clockAt(y('12-20'));
      const advance = await paidAdvance(tx, w, { day: y('12-20'), amount: 5 * JT });
      await tx.paymentRequest.update({ where: { id: advance.request.id }, data: {
        settlementStatus: 'PENDING_FINANCE',
        settlementLines: { create: { lineNo: 1, description: 'Perjalanan', amount: 5 * JT, expenseAccountId: w.accounts.expense.id, expenseDate: utc(y('12-24')) } },
      } });
      expect(await failing(w)).toEqual([['recurring-backlog', y('12-31'), null], ['expense-cutoff', y('12-24'), 5]]);
      await monthEnd(w, y('12'));
      expect(await tx.journalEntry.count({ where: { sourceKey: { startsWith: `RECURRING:${template.id}:${Y}-` } } })).toBe(12);

      clockAt(next('01-10'));
      await postSettlementInTx(tx, advance.request.id, advance.finance, { settlementDate: next('01-10') }, { now: new Date() });
      clockAt(next('01-20'));
      ok(await callRoute(projectGuaranteesRouter, 'post', '/:id/settle', {
        userId: w.userId, params: { id: guarantee.id }, body: { date: next('01-20'), returnAmount: 50 * JT, returnAccountId: w.accounts.cash.id },
      }));
      await monthEnd(w, next('01'));
      clockAt(next('02-10'));
      await sell(w, kept.id, next('02-10'), 30 * JT);

      expect(await failing(w)).toEqual([]);
      expect(await checklist(w)).toMatchObject({ canClose: true, blocking: 0 });
      expect(ok(await close(w)).body).toMatchObject({ isClosed: true });
      for (const day of DAYS) await assertRegistersMatchGl(tx, day, { registers: REGISTERS, before: before.get(day) });
      await assertReports();
    });
  }, 300_000);
});

d('a difference no register explains', () => {
  it('blocks at 5 jt, passes in the baseline, blocks again at 6 jt', async () => {
    await inWorld(async (tx, w) => {
      const accounts = [w.registers.fixedAsset.id, w.registers.guarantee.id, w.registers.employeeAdvance.id];
      for (const id of accounts) await stray(tx, w, id, 5 * JT);
      expect(await failing(w)).toEqual(ASSET_SIDE_CHECKS.map((id) => [id, null, 5]));
      expect(await close(w)).toMatchObject({ status: 400, body: { code: CLOSE_CHECKLIST_FAILED, checklist: { blocking: 3 } } });

      await captureCloseBaseline(tx, w.first, true, REGISTER_CHECKS);
      expect(await failing(w)).toEqual([]);
      expect(await failing(w, w.second)).toEqual([]);
      expect((await checklist(w)).canClose).toBe(true);

      for (const id of accounts) await stray(tx, w, id, JT, y('12-31'));
      expect(await failing(w)).toEqual(ASSET_SIDE_CHECKS.map((id) => [id, null, 6]));
      expect((await close(w)).status).toBe(400);
      await assertReports();
    });
  }, 300_000);

  it('stays in the baseline when the role moves to another account, and does not count before the cut-over', async () => {
    await inWorld(async (tx, w) => {
      for (const id of [w.registers.guarantee.id, w.registers.employeeAdvance.id]) await stray(tx, w, id, 5 * JT);
      await captureCloseBaseline(tx, w.first, true, REGISTER_CHECKS);
      clockAt(y('07-01'));
      await moveRole(tx, w, 'PROJECT_GUARANTEE');
      await moveRole(tx, w, 'EMPLOYEE_ADVANCE');
      expect(await failing(w)).toEqual([]);

      await stray(tx, w, w.registers.fixedAsset.id, JT);
      expect(await failing(w)).toEqual([['fixed-asset-register', null, 1]]);
      await setCutoverDay(tx, next('01-01'));
      expect(await failing(w)).toEqual([]);
      await assertReports();
    });
  }, 300_000);

  it('stays in the baseline when the role moves to an account another role left with its balance', async () => {
    await inWorld(async (tx, w) => {
      await stray(tx, w, w.registers.guarantee.id, 5 * JT);
      await stray(tx, w, w.registers.employeeAdvance.id, 3 * JT);
      await captureCloseBaseline(tx, w.first, true, REGISTER_CHECKS);
      clockAt(y('07-01'));
      await moveRole(tx, w, 'EMPLOYEE_ADVANCE');
      clockAt(y('07-02'));
      await moveRole(tx, w, 'PROJECT_GUARANTEE', w.registers.employeeAdvance.id);
      expect(await failing(w)).toEqual([]);

      await stray(tx, w, w.registers.employeeAdvance.id, JT, y('08-01'));
      expect(await failing(w)).toEqual([['guarantee-register', null, 6]]);
      await assertReports();
    });
  }, 300_000);

  it('is captured from the open years only: a closed year does not fix a smaller amount', async () => {
    await inWorld(async (tx, w) => {
      const accounts = [w.registers.fixedAsset.id, w.registers.guarantee.id, w.registers.employeeAdvance.id];
      for (const id of accounts) await stray(tx, w, id, 2 * JT);
      await tx.fiscalYear.update({ where: { id: w.first.id }, data: { isClosed: true } });
      for (const id of accounts) await stray(tx, w, id, 3 * JT, next('06-01'));

      // The deploy step runs the capture year by year, oldest first.
      const captured = [];
      for (const { id } of [w.first, w.second]) {
        const fy = await tx.fiscalYear.findUniqueOrThrow({ where: { id } });
        const own = (await captureCloseBaseline(tx, fy, true, REGISTER_CHECKS)).filter((c) => accounts.some((a) => c.item.key === `Account:${a}`));
        captured.push(own.map((c) => [c.checkId, Number(c.item.amount) / JT, c.added]));
      }
      expect(captured).toEqual([[], ASSET_SIDE_CHECKS.map((id) => [id, 5, true])]);
      expect(await failing(w, w.second)).toEqual([]);
      await assertReports();
    });
  }, 300_000);

  it('does not block on what a cancel leaves behind after a role move, before or after the sweep', async () => {
    await inWorld(async (tx, w) => {
      clockAt(y('11-10'));
      const guarantee = await depositGuarantee(w, { day: y('11-10'), amount: 50 * JT });
      const advance = await paidAdvance(tx, w, { day: y('11-10'), amount: 5 * JT });
      clockAt(y('12-01'));
      await moveRole(tx, w, 'PROJECT_GUARANTEE');
      await moveRole(tx, w, 'EMPLOYEE_ADVANCE');
      clockAt(next('01-05'));
      ok(await callRoute(projectGuaranteesRouter, 'patch', '/:id/cancel', { ...w.actor, params: { id: guarantee.id }, body: { reason: 'Salah input' } }));
      await cancelPaymentRequestPaymentInTx(tx, advance.request.id, advance.finance, 'Salah bayar');
      // Both accounts of both roles differ on 31 December, each pair by opposite amounts.
      expect(await findGuaranteeRegisterDiffs(tx, { asOf: y('12-31') })).toHaveLength(2);
      expect(await findEmployeeAdvanceDiffs(tx, { asOf: y('12-31') })).toHaveLength(2);
      expect(await failing(w)).toEqual([]);

      for (const role of ['PROJECT_GUARANTEE', 'EMPLOYEE_ADVANCE']) {
        ok(await callRoute(systemAccountsRouter, 'post', '/:role/sweep', { params: { role }, body: { reason: 'Sisa batal' }, userId: w.userId, role: 'Admin' }));
      }
      expect(await failing(w)).toEqual([]);
      expect(await failing(w, w.second)).toEqual([]);
      await assertReports();
    });
  }, 300_000);
});

d('the reimbursement payable (10.P2)', () => {
  const CHECK = 'reimbursement-payable-register';
  /** A reimbursement booked on its last approval, on the clock's day. */
  async function booked(tx: Tx, w: World, spentOn: string, amount: number) {
    const r = await reimbursement(tx, w, spentOn, amount);
    await tx.paymentRequest.update({ where: { id: r.id }, data: { status: 'PENDING_FINANCE' } });
    await approvePaymentRequestInTx(tx, r.id, r.finance, {}, { now: new Date() });
    return r;
  }
  /** An amount the payable owes that no payment request explains. */
  const strayPayable = (tx: Tx, w: World, accountId: string, amount: number, day = y('06-01')) => postReportJournal(tx, w, {
    at: day, accountRule: DOCUMENT_RULE, lines: [{ accountId: w.accounts.capital.id, debit: amount }, { accountId, credit: amount }],
  });
  const own = async (w: World, fy?: FiscalYear) => (await failing(w, fy)).filter(([id]) => id === CHECK);

  it('booked in December and paid in January does not block', async () => {
    await inWorld(async (tx, w) => {
      await tx.approvalRule.updateMany({ where: { documentType: 'PaymentRequest' }, data: { isActive: false } });
      clockAt(y('12-29'));
      const r = await booked(tx, w, y('12-28'), 3 * JT);
      expect(await failing(w)).toEqual([]);
      clockAt(next('01-05'));
      await r.pay(next('01-05'));
      expect(await failing(w)).toEqual([]);
      expect(await failing(w, w.second)).toEqual([]);
      expect(ok(await close(w)).body).toMatchObject({ isClosed: true });
      await assertReports();
    });
  }, 300_000);

  it('a difference on the account the role left after the year end still blocks, and its baseline follows the role', async () => {
    await inWorld(async (tx, w) => {
      await strayPayable(tx, w, w.registers.reimbursePayable.id, 5 * JT);
      clockAt(next('01-10'));
      await moveRole(tx, w, 'EMPLOYEE_REIMBURSE_PAYABLE');
      expect(await own(w)).toEqual([[CHECK, null, 5]]);
      expect(await own(w, w.second)).toEqual([[CHECK, null, 5]]);

      await captureCloseBaseline(tx, w.first, true, [CHECK]);
      expect(await own(w)).toEqual([]);
      expect(await own(w, w.second)).toEqual([]);
      await assertReports();
    });
  }, 300_000);

  it('what a cancel leaves behind after a role move does not block, before or after the sweep', async () => {
    await inWorld(async (tx, w) => {
      await tx.approvalRule.updateMany({ where: { documentType: 'PaymentRequest' }, data: { isActive: false } });
      clockAt(y('11-10'));
      const r = await booked(tx, w, y('11-09'), 4 * JT);
      clockAt(y('12-01'));
      await moveRole(tx, w, 'EMPLOYEE_REIMBURSE_PAYABLE');
      clockAt(next('01-05'));
      await cancelPaymentRequestInTx(tx, r.id, r.finance, 'Nota ganda', { mayVoid: true });
      expect(await findReimbursePayableDiffs(tx, { asOf: y('12-31') })).toHaveLength(2);
      expect(await failing(w)).toEqual([]);
      ok(await callRoute(systemAccountsRouter, 'post', '/:role/sweep', { params: { role: 'EMPLOYEE_REIMBURSE_PAYABLE' }, body: { reason: 'Sisa batal' }, userId: w.userId, role: 'Admin' }));
      expect(await failing(w)).toEqual([]);
      expect(await failing(w, w.second)).toEqual([]);
      await assertReports();
    });
  }, 300_000);

  it('blocks at 5 jt, passes in the baseline, blocks again at 6 jt', async () => {
    await inWorld(async (tx, w) => {
      await strayPayable(tx, w, w.registers.reimbursePayable.id, 5 * JT);
      expect(await failing(w)).toEqual([[CHECK, null, 5]]);
      expect(await close(w)).toMatchObject({ status: 400, body: { code: CLOSE_CHECKLIST_FAILED, checklist: { blocking: 1 } } });
      await captureCloseBaseline(tx, w.first, true, [CHECK]);
      expect(await failing(w)).toEqual([]);
      await strayPayable(tx, w, w.registers.reimbursePayable.id, JT, y('12-31'));
      expect(await failing(w)).toEqual([[CHECK, null, 6]]);
      await assertReports();
    });
  }, 300_000);
});

d('warnings', () => {
  it('a reimbursement spent on 28 December: warned until December books it, and never blocks', async () => {
    await inWorld(async (tx, w) => {
      clockAt(y('12-28'));
      const late = await reimbursement(tx, w, y('12-28'), 3 * JT);
      const inTime = await reimbursement(tx, w, y('12-28'), 2 * JT);
      const withdrawn = await reimbursement(tx, w, y('12-28'), JT);
      await tx.paymentRequest.update({ where: { id: withdrawn.id }, data: { status: 'CANCELLED' } });
      expect((await failing(w)).map(([id, day]) => [id, day])).toEqual([['expense-cutoff', y('12-28')], ['expense-cutoff', y('12-28')]]);
      await inTime.pay(y('12-30'));
      clockAt(next('01-05'));
      await late.pay(next('01-05'));
      expect(await failing(w)).toEqual([['expense-cutoff', y('12-28'), 3]]);
      expect(await failing(w, w.second)).toEqual([]);
      expect(ok(await close(w)).body).toMatchObject({ isClosed: true });
      await assertReports();
    });
  }, 300_000);

  it('lists the due days of the year without a journal, not those of the next one', async () => {
    await inWorld(async (tx, w) => {
      clockAt(y('11-01'));
      await journalTemplate(w, { nextRunDay: y('11-30'), amount: JT, dayOfMonth: 31 });
      expect(await failing(w)).toEqual([['recurring-backlog', y('11-30'), null], ['recurring-backlog', y('12-31'), null]]);
      expect((await checklist(w)).canClose).toBe(true);
      await runDueTemplates(w.userId, new Date(`${next('01-02')}T02:00:00+07:00`));
      expect(await failing(w)).toEqual([]);
      expect((await failing(w, w.second)).slice(0, 2)).toEqual([['recurring-backlog', next('01-31'), null], ['recurring-backlog', next('02-29'), null]]);
      await assertReports();
    });
  }, 300_000);
});
