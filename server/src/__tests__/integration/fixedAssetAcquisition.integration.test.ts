/**
 * E8-R4 (PR-10.A4a): registering a fixed asset together with the journal that carries its cost.
 * - NEW_JOURNAL 120 jt: the asset account moves by 120 jt, as much as the register; an expense account
 *   as the asset account, and a payable or expense account as the counter account, are refused.
 * - LINK_JOURNAL: the linked assets never cost more than the journal debits; journals of other modules
 *   are refused; a locked month is not (nothing is posted), a closed year has its months decided first
 *   (fixedAssetOpening.integration.test.ts). A journal dated after the first depreciation entry, or one
 *   that carries accumulated depreciation, is refused.
 * - A linked journal cannot be cancelled, from the Journal menu or from its payment request.
 * - Committed races: two links to one journal, a link against a cancel (Journal menu, settlement, accrued
 *   reimbursement), two new acquisition journals.
 * Fixture year 2444: rollback transactions, and committed rows deleted afterwards for the races.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import Decimal from 'decimal.js';
import type { JournalSourceType } from '@prisma/client';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, client: null as PrismaClient | null }));
/** The rollback transaction while one is open, else the real client (races need separate connections). */
vi.mock('../../lib/prisma', () => {
  const inTx = txPrismaProxy(state);
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_target, key: string) => {
        const target = (state.tx ? inTx : state.client) as unknown as Record<string, unknown>;
        const value = target[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }),
  };
});

import fixedAssetsRouter from '../../routes/fixedAssets';
import journalsRouter from '../../routes/journals';
import paymentRequestsRouter from '../../routes/paymentRequests';
import coaRouter from '../../routes/coa';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { ACCOUNT_CONTROL, ACCOUNT_ROLE_REQUIRED, ACCOUNT_ROOT_TYPE } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { JOURNAL_NOT_MANUAL } from '../../services/journalCancelGuard';
import { JOURNAL_LINKED_FIXED_ASSET } from '../../services/assets/assetJournalLink';
import {
  ACQUISITION_EXCEEDS_JOURNAL, ACQUISITION_JOURNAL_HAS_ACCUMULATED, ACQUISITION_JOURNAL_INACTIVE, ACQUISITION_JOURNAL_NOT_FOUND,
  ACQUISITION_JOURNAL_SOURCE, ACQUISITION_JOURNAL_TOO_LATE, claimLinkedJournal, registerFixedAssetInTx,
} from '../../services/assets/fixedAssetAcquisition';
import { CLOSED_MONTHS_UNDECIDED } from '../../services/assets/fixedAssetOpening';
import { cancelPaymentRequestInTx, createPaymentRequestInTx, payPaymentRequestInTx } from '../../services/paymentRequestService';
import { cancelSettlementPostingInTx } from '../../services/paymentRequestSettlementService';
import { PERIOD_CLOSED, PERIOD_LOCKED } from '../../utils/periodGuard';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, createReportWorld, leaf, mapCashAccount, postReportJournal } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, createAssetAccounts, createRegisterWorld, mapRegisterRole, paidAdvance, registerDifferences,
  type RegisterSnapshot, type RegisterWorld, depreciateFromNextMonth,
} from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2444;
const JT = 1_000_000;
const day = (md: string) => `${Y}-${md}`;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
  state.client = prisma;
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

afterEach(() => { vi.useRealTimers(); });

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

interface World extends RegisterWorld {
  actor: { userId: string; role: string };
  before: RegisterSnapshot;
}

/** Runs `fn` in a rolled back world; afterwards the reports agree and the asset register equals the GL. */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>) {
  const reset = () => {
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  };
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await depreciateFromNextMonth(tx);
      reset();
      try {
        const base = await createRegisterWorld(tx, Y);
        const w: World = {
          ...base,
          actor: await createCapUser(tx, ['doc.cancel', 'journal.control'], { perms: { payment_request: 'edit' } }),
          before: await registerDifferences(tx, day('12-31'), ['assets']),
        };
        await fn(tx, w);
        await assertRegistersMatchGl(tx, day('12-31'), { registers: ['assets'], before: w.before });
        await assertReportsAgree(tx, { day: day('12-31'), fyStart: day('01-01') });
      } finally {
        state.tx = null;
        reset();
      }
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

interface AssetAccountIds { asset: string; accum: string; expense: string }

const assetBody = <T extends object>(accounts: AssetAccountIds, over: T) => ({
  name: 'IT-A4A Mesin',
  category: 'IT-A4A',
  acquisitionDate: day('03-10'),
  acquisitionCost: 120 * JT,
  usefulLifeMonths: 60,
  assetAccountId: accounts.asset,
  depreciationAccountId: accounts.expense,
  accumulatedDepAccountId: accounts.accum,
  ...over,
});

const register = (w: World, over: Record<string, unknown>): Promise<RouteResult> => callRoute(fixedAssetsRouter, 'post', '/', {
  ...w.actor,
  body: assetBody({ asset: w.registers.fixedAsset.id, accum: w.registers.accumulated.id, expense: w.registers.depreciationExpense.id }, over),
});
const bought = (w: World, over: Record<string, unknown> = {}) =>
  register(w, { acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id, ...over });
const linked = (w: World, journalId: string, cost: number, over: Record<string, unknown> = {}) =>
  register(w, { acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journalId, acquisitionCost: cost, ...over });
const cancelFromMenu = (w: World, id: string) => callRoute(journalsRouter, 'patch', '/:id/cancel', { ...w.actor, params: { id }, body: {} });

/** A purchase someone journaled: DR the asset leaf / CR cash. */
const purchase = async (tx: Tx, w: World, cost: number, sourceType: JournalSourceType = 'MANUAL', at = day('03-05')) =>
  (await postReportJournal(tx, w, {
    at, sourceType, lines: [{ accountId: w.registers.fixedAsset.id, debit: cost }, { accountId: w.accounts.cash.id, credit: cost }],
  })).journal;

const glOf = async (tx: Tx, accountId: string) =>
  Number((await accountBalancesAsOf(tx, day('12-31'), { accountIds: [accountId] })).get(accountId)?.balance ?? 0);
const assetsOf = (tx: Tx) => tx.fixedAsset.count({ where: { category: 'IT-A4A' } });

const refused = (code: string) => ({ status: 400, body: { code } });

d('NEW_JOURNAL (E8-R4)', () => {
  it('120 jt: the asset account and the register move by 120 jt with one journal of the acquisition day', async () => {
    await inWorld(async (tx, w) => {
      const r = await bought(w);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.assetNumber).toMatch(/^FA-\d{6}-\d{4}$/);
      expect(r.body).toMatchObject({ acquisitionSource: 'NEW_JOURNAL', acquisitionJournalEntry: { status: 'Submitted' } });

      const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id: r.body.acquisitionJournalEntryId }, include: { items: true } });
      expect(journal).toMatchObject({ sourceType: 'SYSTEM_DOC', sourceKey: `ASSET_ACQUISITION:${r.body.id}`, fiscalYearId: w.fy.id });
      expect(journal.date.toISOString()).toBe(`${day('03-10')}T00:00:00.000Z`);
      expect(journal.entryNumber).toMatch(new RegExp(`^JV-${Y}03-\\d{4}$`));
      expect(journal.items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)])).toEqual(expect.arrayContaining([
        [w.registers.fixedAsset.id, 120 * JT, 0], [w.accounts.cash.id, 0, 120 * JT],
      ]));
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(120 * JT);
      expect(await glOf(tx, w.accounts.cash.id)).toBe(-120 * JT);
      const first = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: r.body.id }, orderBy: { seq: 'asc' } });
      expect(first.periodDate.toISOString().slice(0, 10)).toBe(day('04-01'));

      expect(await cancelFromMenu(w, journal.id)).toMatchObject(refused(JOURNAL_NOT_MANUAL));
    });
  });

  it('a lease liability may be the counter account; a payable, an expense, a tax or the asset account may not', async () => {
    await inWorld(async (tx, w) => {
      const lease = await leaf(tx, 'LEASING', 'LIABILITY', 'NON_CURRENT_LIABILITY', 'FINANCING');
      const tax = await leaf(tx, 'PPN-KELUARAN', 'LIABILITY', 'CURRENT_LIABILITY', 'OPERATING');
      await tx.systemAccountMapping.create({ data: { role: 'TAX_OUTPUT', accountId: tax.id, sortOrder: 900 } });
      await mapRegisterRole(tx, 'AP', w.accounts.payable.id);

      expect((await bought(w, { counterAccountId: lease.id })).status).toBe(201);
      expect(await bought(w, { counterAccountId: w.accounts.payable.id })).toMatchObject(refused(ACCOUNT_CONTROL));
      expect(await bought(w, { counterAccountId: tax.id })).toMatchObject(refused(ACCOUNT_CONTROL));
      expect(await bought(w, { counterAccountId: w.registers.reimbursePayable.id })).toMatchObject(refused(ACCOUNT_CONTROL));
      expect(await bought(w, { counterAccountId: w.accounts.expense.id })).toMatchObject(refused(ACCOUNT_ROOT_TYPE));
      expect(await bought(w, { counterAccountId: w.registers.fixedAsset.id })).toMatchObject(refused(ACCOUNT_ROOT_TYPE));
      expect(await glOf(tx, lease.id)).toBe(120 * JT);
      expect(await assetsOf(tx)).toBe(1);

      const list = await callRoute(coaRouter, 'get', '/flat', { ...w.actor, query: { rule: 'asset_acquisition_counter' } });
      const ids = new Set((list.body as Array<{ id: string }>).map((a) => a.id));
      expect([lease, w.accounts.cash, w.accounts.payable, tax, w.accounts.expense].map((a) => ids.has(a.id))).toEqual([true, true, false, false, false]);
    });
  });

  it('refuses accounts without the role of their field and a missing source or its field; nothing is stored', async () => {
    await inWorld(async (tx, w) => {
      expect(await bought(w, { assetAccountId: w.accounts.expense.id })).toMatchObject(refused(ACCOUNT_ROLE_REQUIRED));
      expect(await bought(w, { accumulatedDepAccountId: w.registers.fixedAsset.id })).toMatchObject(refused(ACCOUNT_ROLE_REQUIRED));
      expect(await bought(w, { depreciationAccountId: w.accounts.expense.id })).toMatchObject(refused(ACCOUNT_ROLE_REQUIRED));
      for (const over of [
        { acquisitionSource: undefined }, { acquisitionSource: 'LEGACY' }, { counterAccountId: null },
        { acquisitionSource: 'LINK_JOURNAL' },
      ]) expect((await bought(w, over)).status, JSON.stringify(over)).toBe(400);
      expect(await assetsOf(tx)).toBe(0);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(0);
    });
  });
});

d('LINK_JOURNAL (E8-R4)', () => {
  it('assets of 60 jt each on a journal of 100 jt: the second is refused, 40 jt still fits; the journal stays', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w, 100 * JT);
      const first = await linked(w, journal.id, 60 * JT);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      expect(first.body).toMatchObject({ acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntry: { id: journal.id } });
      expect(await linked(w, journal.id, 60 * JT)).toMatchObject(refused(ACQUISITION_EXCEEDS_JOURNAL));
      expect(await linked(w, journal.id, 40 * JT + 0.01)).toMatchObject(refused(ACQUISITION_EXCEEDS_JOURNAL));
      const second = await linked(w, journal.id, 40 * JT);
      expect(second.status).toBe(201);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(100 * JT);

      const cancel = await cancelFromMenu(w, journal.id);
      expect(cancel).toMatchObject(refused(JOURNAL_LINKED_FIXED_ASSET));
      expect(cancel.body.error).toContain(first.body.assetNumber);
      expect(cancel.body.error).toContain(second.body.assetNumber);
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: journal.id } })).status).toBe('Submitted');

      // Registrations taken back claim nothing: the journal can go.
      await tx.fixedAsset.updateMany({ where: { acquisitionJournalEntryId: journal.id }, data: { status: 'Cancelled' } });
      const after = await cancelFromMenu(w, journal.id);
      expect(after.status, JSON.stringify(after.body)).toBe(200);
    });
  });

  it('refuses journals of other modules, cancelled and unknown journals', async () => {
    await inWorld(async (tx, w) => {
      // SYSTEM_DOC is the source of a role remap reclass and of an asset's own acquisition journal.
      for (const sourceType of ['OPENING', 'FY_CLOSE', 'DEPRECIATION', 'SYSTEM_DOC', 'RECURRING'] as const) {
        const journal = await purchase(tx, w, 100 * JT, sourceType);
        expect(await linked(w, journal.id, 60 * JT), sourceType).toMatchObject(refused(ACQUISITION_JOURNAL_SOURCE));
        await tx.journalEntry.update({ where: { id: journal.id }, data: { sourceType: 'MANUAL' } });
        expect((await cancelFromMenu(w, journal.id)).status).toBe(200);
        expect(await linked(w, journal.id, 60 * JT), sourceType).toMatchObject(refused(ACQUISITION_JOURNAL_INACTIVE));
      }
      const own = await bought(w);
      expect(await linked(w, own.body.acquisitionJournalEntryId, JT)).toMatchObject(refused(ACQUISITION_JOURNAL_SOURCE));
      expect(await linked(w, w.fy.id, JT)).toMatchObject(refused(ACQUISITION_JOURNAL_NOT_FOUND));
      expect(await assetsOf(tx)).toBe(1);
    });
  });

  it('links any month of a settlement over several months, not only the journal the request points at', async () => {
    await inWorld(async (tx, w) => {
      const { request } = await paidAdvance(tx, w, { day: day('01-05'), amount: 5 * JT });
      const journal = await purchase(tx, w, 100 * JT, 'SYSTEM_DOC');
      expect(await linked(w, journal.id, 100 * JT)).toMatchObject(refused(ACQUISITION_JOURNAL_SOURCE));
      await tx.paymentRequestJournal.create({
        data: { paymentRequestId: request.id, journalEntryId: journal.id, kind: 'SETTLEMENT', originDay: new Date(`${day('03-05')}T00:00:00.000Z`) },
      });
      const r = await linked(w, journal.id, 100 * JT);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    });
  });

  it('refuses a journal dated after the first depreciation entry; from that day on the register equals the GL', async () => {
    await inWorld(async (tx, w) => {
      const days = [day('03-31'), day('04-01'), day('11-30')];
      const before = new Map<string, RegisterSnapshot>();
      for (const at of days) before.set(at, await registerDifferences(tx, at, ['assets']));

      // Acquired on 10 March, so the first entry is dated 1 April.
      const late = await purchase(tx, w, 120 * JT, 'MANUAL', day('04-02'));
      expect(await linked(w, late.id, 120 * JT)).toMatchObject(refused(ACQUISITION_JOURNAL_TOO_LATE));
      expect((await linked(w, late.id, 50 * JT, { acquisitionDate: day('04-01') })).status).toBe(201);
      // Without a schedule nothing is depreciated before the journal.
      expect((await linked(w, late.id, 70 * JT, { salvageValue: 70 * JT })).status).toBe(201);

      const onTime = await purchase(tx, w, 60 * JT, 'MANUAL', day('04-01'));
      const asset = await linked(w, onTime.id, 60 * JT);
      expect(asset.status, JSON.stringify(asset.body)).toBe(201);
      const first = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: asset.body.id }, orderBy: { seq: 'asc' } });
      // April can be posted once it has begun.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${day('04-15')}T03:00:00Z`) });
      const posted = await callRoute(fixedAssetsRouter, 'post', '/:id/depreciate', {
        ...w.actor, params: { id: asset.body.id }, body: { entryId: first.id },
      });
      expect(posted.status, JSON.stringify(posted.body)).toBe(200);
      expect(await glOf(tx, w.registers.accumulated.id)).toBe(-JT);
      for (const at of days) await assertRegistersMatchGl(tx, at, { registers: ['assets'], before: before.get(at) });
    });
  });

  it('refuses a journal that carries accumulated depreciation, whichever contra account the asset names', async () => {
    await inWorld(async (tx, w) => {
      const { accum: other } = await createAssetAccounts(tx);
      const { journal } = await postReportJournal(tx, w, {
        at: day('01-01'),
        lines: [
          { accountId: w.registers.fixedAsset.id, debit: 100 * JT },
          { accountId: w.registers.accumulated.id, credit: 40 * JT },
          { accountId: w.accounts.capital.id, credit: 60 * JT },
        ],
      });
      const january = { acquisitionDate: day('01-01') };
      expect(await linked(w, journal.id, 100 * JT, january)).toMatchObject(refused(ACQUISITION_JOURNAL_HAS_ACCUMULATED));
      expect(await linked(w, journal.id, 60 * JT, { ...january, accumulatedDepAccountId: other.id }))
        .toMatchObject(refused(ACQUISITION_JOURNAL_HAS_ACCUMULATED));
      expect(await assetsOf(tx)).toBe(0);
      expect((await cancelFromMenu(w, journal.id)).status).toBe(200);
    });
  });

  it('a locked month takes a link but no new journal; a closed year takes no new journal and asks about its months', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w, 100 * JT, 'CASH_BOOK');
      const lockDate = new Date(`${day('03-31')}T00:00:00.000Z`);
      await tx.periodLock.upsert({ where: { id: 1 }, create: { id: 1, lockDate }, update: { lockDate } });
      expect(await bought(w)).toMatchObject(refused(PERIOD_LOCKED));
      expect((await linked(w, journal.id, 60 * JT)).status).toBe(201);

      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
      expect(await bought(w)).toMatchObject(refused(PERIOD_CLOSED));
      expect(await linked(w, journal.id, 40 * JT)).toMatchObject({ status: 409, body: { code: CLOSED_MONTHS_UNDECIDED } });

      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });
      expect((await linked(w, journal.id, 40 * JT)).status).toBe(201);
    });
  });

  it('bought through a payment request and linked: cancelling the payment is refused and names the asset', async () => {
    await inWorld(async (tx, w) => {
      const type = await tx.paymentRequestType.create({
        data: { code: `ITA4A-${w.fy.id.slice(0, 8)}`, name: 'IT-A4A Pembelian', kind: 'OTHER', requiresSettlement: false },
      });
      const request = await createPaymentRequestInTx(tx, { id: w.userId, role: 'Admin', isSuperAdmin: false, isFinance: false }, {
        typeId: type.id, payeeKind: 'EMPLOYEE', payeeName: 'IT-A4A', purpose: 'IT-A4A mesin',
        lines: [{ description: 'Mesin', amount: 80 * JT, expenseAccountId: w.registers.fixedAsset.id }],
      });
      await tx.paymentRequest.update({ where: { id: request.id }, data: { status: 'APPROVED' } });
      const finance = { id: w.actor.userId, role: w.actor.role, isSuperAdmin: false, isFinance: true };
      const { journal } = await payPaymentRequestInTx(tx, request.id, finance, { cashAccountId: w.accounts.cash.id, paymentDate: day('03-08') });
      const asset = await linked(w, journal.id, 80 * JT);
      expect(asset.status, JSON.stringify(asset.body)).toBe(201);

      const cancelPayment = () => callRoute(paymentRequestsRouter, 'post', '/:id/cancel-payment', {
        ...w.actor, params: { id: request.id }, body: { reason: 'Salah bayar' },
      });
      const r = await cancelPayment();
      expect(r, JSON.stringify(r.body)).toMatchObject(refused(JOURNAL_LINKED_FIXED_ASSET));
      expect(r.body.error).toContain(asset.body.assetNumber);
      expect(await tx.paymentRequest.findUniqueOrThrow({ where: { id: request.id } })).toMatchObject({ status: 'PAID', journalEntryId: journal.id });
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(80 * JT);

      await tx.fixedAsset.update({ where: { id: asset.body.id }, data: { status: 'Cancelled' } });
      expect((await cancelPayment()).status).toBe(200);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(0);
    });
  });
});

d('committed races on one acquisition journal', () => {
  /** A committed world with one manual purchase of 100 jt; `cleanup` deletes all of it. */
  async function committed() {
    const db = prisma as unknown as Tx;
    const base = await createReportWorld(db, Y);
    const assets = await createAssetAccounts(db);
    await mapCashAccount(db, base.accounts.cash.id);
    systemAccounts.invalidateCache();
    const { journal } = await prisma.$transaction((tx) => postReportJournal(tx, base, {
      at: day('03-05'), lines: [{ accountId: assets.asset.id, debit: 100 * JT }, { accountId: base.accounts.cash.id, credit: 100 * JT }],
    }));
    const canceller = await createCapUser(db, ['doc.cancel']);
    const ids: AssetAccountIds = { asset: assets.asset.id, accum: assets.accum.id, expense: assets.expense.id };
    const post = (over: Record<string, unknown>) => callRoute(fixedAssetsRouter, 'post', '/', { userId: base.userId, body: assetBody(ids, over) });
    const accountIds = [...Object.values(ids), ...Object.values(base.accounts).map((a) => a.id)];
    const cleanup = async () => {
      const inYear = { fiscalYearId: base.fy.id };
      await prisma.depreciationEntry.deleteMany({ where: { fixedAsset: inYear } });
      await prisma.fixedAsset.deleteMany({ where: inYear });
      await prisma.accountingLedgerEntry.deleteMany({ where: inYear });
      await prisma.journalItem.deleteMany({ where: { journalEntry: inYear } });
      await prisma.journalEntry.deleteMany({ where: inYear });
      await prisma.systemAccountMapping.deleteMany({ where: { accountId: { in: accountIds } } });
      await prisma.account.deleteMany({ where: { id: { in: accountIds } } });
      await prisma.party.deleteMany({ where: { id: { in: [base.customer.id, base.supplier.id] } } });
      await prisma.fiscalYear.delete({ where: { id: base.fy.id } });
      await prisma.user.delete({ where: { id: canceller.userId } });
      await prisma.role.delete({ where: { key: canceller.role } });
      systemAccounts.invalidateCache();
    };
    return { base, ids, journal, canceller, post, cleanup };
  }

  it('two links of 60 jt at once: one passes; a cancel during an uncommitted link is refused', async () => {
    const f = await committed();
    try {
      const link = () => f.post({ acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: f.journal.id, acquisitionCost: 60 * JT });
      const both = await Promise.all([link(), link()]);
      expect(both.map((r) => r.status).sort(), JSON.stringify(both.map((r) => r.body))).toEqual([201, 400]);
      expect(both.find((r) => r.status === 400)!.body.code).toBe(ACQUISITION_EXCEEDS_JOURNAL);

      // A cancel that starts while a link is not committed yet waits for it, then sees the asset.
      await prisma.fixedAsset.updateMany({ where: { fiscalYearId: f.base.fy.id }, data: { status: 'Cancelled' } });
      let cancel!: Promise<RouteResult>;
      await prisma.$transaction(async (tx) => {
        const body = assetBody(f.ids, { acquisitionCost: 60 * JT });
        await registerFixedAssetInTx(tx, {
          ...body, salvageValue: 0, acquisitionDay: body.acquisitionDate, acquisition: { source: 'LINK_JOURNAL', journalEntryId: f.journal.id },
        }, f.base.userId);
        cancel = callRoute(journalsRouter, 'patch', '/:id/cancel', { ...f.canceller, params: { id: f.journal.id }, body: {} });
        await new Promise((r) => setTimeout(r, 400));
      }, { timeout: 15_000 });
      expect(await cancel).toMatchObject(refused(JOURNAL_LINKED_FIXED_ASSET));
      expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: f.journal.id } })).status).toBe('Submitted');
    } finally {
      await f.cleanup();
    }
  });

  it.each(['SETTLEMENT', 'ACCRUAL'] as const)('a cancel of the %s journal waits for a link under way, no 40P01, and is then refused', async (kind) => {
    const f = await committed();
    const isSettlement = kind === 'SETTLEMENT';
    const type = await prisma.paymentRequestType.create({
      data: { code: `ITA4A-${f.base.fy.id.slice(0, 8)}`, name: 'IT-A4A', kind: isSettlement ? 'CASH_ADVANCE' : 'REIMBURSEMENT', requiresSettlement: isSettlement },
    });
    const request = await prisma.paymentRequest.create({ data: {
      number: `PP-ITA4A-${f.base.fy.id.slice(0, 8)}`, requesterId: f.canceller.userId, typeId: type.id, payeeName: 'IT-A4A', purpose: 'IT-A4A mesin', totalAmount: 100 * JT,
      ...(isSettlement ? { status: 'PAID', settlementStatus: 'SETTLED' } : { status: 'APPROVED' }),
      journals: { create: [{ journalEntryId: f.journal.id, kind, originDay: new Date(`${day('03-05')}T00:00:00.000Z`) }] },
    } });
    const finance = { id: f.base.userId, role: 'Admin', isSuperAdmin: false, isFinance: true };
    try {
      let cancel!: Promise<unknown>;
      const body = assetBody(f.ids, { acquisitionCost: 100 * JT });
      const link = prisma.$transaction(async (tx) => {
        // Where a registration stands once it has the journal and before it asks for the accounts.
        await claimLinkedJournal(tx, {
          journalEntryId: f.journal.id, assetAccountId: f.ids.asset, cost: new Decimal(100 * JT), date: new Date(`${day('03-10')}T00:00:00.000Z`), firstEntryDay: null,
        });
        cancel = prisma.$transaction((t2) => (isSettlement
          ? cancelSettlementPostingInTx(t2, request.id, finance, 'Salah posting')
          : cancelPaymentRequestInTx(t2, request.id, finance, 'Salah posting', { mayVoid: true })), { timeout: 15_000 }).then(() => 'cancelled', (e: unknown) => e);
        await new Promise((r) => setTimeout(r, 600));
        await registerFixedAssetInTx(tx, {
          ...body, salvageValue: 0, acquisitionDay: body.acquisitionDate, acquisition: { source: 'LINK_JOURNAL', journalEntryId: f.journal.id },
        }, f.base.userId);
        return 'linked';
      }, { timeout: 15_000 }).catch((e: unknown) => e);
      expect(await link).toBe('linked');
      expect(await cancel).toMatchObject({ code: JOURNAL_LINKED_FIXED_ASSET });
      expect((await prisma.journalEntry.findUniqueOrThrow({ where: { id: f.journal.id } })).status).toBe('Submitted');
    } finally {
      await prisma.paymentRequest.delete({ where: { id: request.id } });
      await prisma.paymentRequestType.delete({ where: { id: type.id } });
      await f.cleanup();
    }
  });

  it('four acquisitions on the same accounts at once: four numbers, no deadlock', async () => {
    const f = await committed();
    try {
      const results = await Promise.all([1, 2, 3, 4].map((n) => f.post({
        acquisitionSource: 'NEW_JOURNAL', counterAccountId: f.base.accounts.cash.id, acquisitionCost: n * JT,
      })));
      expect(results.map((r) => r.status), JSON.stringify(results.map((r) => r.body))).toEqual([201, 201, 201, 201]);
      expect(new Set(results.map((r) => r.body.assetNumber)).size).toBe(4);
      expect(new Set(results.map((r) => r.body.acquisitionJournalEntryId)).size).toBe(4);
      const asset = await prisma.account.findUniqueOrThrow({ where: { id: f.ids.asset } });
      expect(Number(asset.balance)).toBe(110 * JT);
    } finally {
      await f.cleanup();
    }
  });
});
