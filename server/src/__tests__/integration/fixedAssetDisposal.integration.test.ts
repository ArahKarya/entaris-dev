/**
 * E8-R3 (PR-10.A3a): a disposal posts its journal and can be taken back
 * (services/assets/fixedAssetDisposal.ts). Fixture years 2440-2441 (2439 = a year without a fiscal year).
 * The clock is set per test.
 *
 * - Machine of 100 jt with 60 jt accumulated: sold for 50 jt (gain 10), for 30 jt (loss 10), scrapped
 *   (loss 40); the depreciation up to the month of the disposal is posted with it; register = GL, the
 *   cash flow statement shows the proceeds under investing; a cancel restores everything but that depreciation.
 * - Refused: later depreciation already posted, dates outside the books or after today, a closed year
 *   (nothing stays posted), an unconfirmed LEGACY asset, a proceeds account that is a control, tax or register
 *   account (one only another asset uses included); an account that cannot be posted to, by the preview too.
 * - Months of a closed or missing year: 409 until acknowledged; a locked month is posted and holds nothing back.
 * - Two disposals at once: one journal; a disposal next to a depreciation run on the same accounts: no deadlock.
 *
 * Rollback transactions, except the parallel test, which commits a fiscal year and deletes it again.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PrismaClient, type FixedAsset } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import Decimal from 'decimal.js';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

/** Routes run on the rollback transaction while `tx` is set, otherwise on the real client (parallel test). */
const state = vi.hoisted(() => ({ tx: null as Tx | null, client: null as PrismaClient | null }));
vi.mock('../../lib/prisma', () => {
  const rollback = txPrismaProxy(state);
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_target, key: string) => {
        if (state.tx || !state.client) return (rollback as unknown as Record<string, unknown>)[key];
        const value = (state.client as unknown as Record<string, unknown>)[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(state.client) : value;
      },
    }),
  };
});

import coaRouter from '../../routes/coa';
import fixedAssetsRouter from '../../routes/fixedAssets';
import partiesRouter from '../../routes/parties';
import reportsRouter from '../../routes/reports';
import {
  ASSET_LEGACY_UNCONFIRMED, DISPOSAL_BEFORE_POSTED_DEPRECIATION, DISPOSAL_DATE_INVALID, DISPOSAL_HAS_ARREARS, DISPOSAL_INPUT_INVALID,
  DISPOSAL_JOURNAL_MISSING,
} from '../../services/assets/fixedAssetDisposal';
import { DEPRECIATION_MAY_BE_IN_OPENING, DEPRECIATION_PERIOD_CLOSED } from '../../services/assets/fixedAssetPosting';
import { buildMonthlySchedule, firstDepreciationPeriod } from '../../services/assets/monthlySchedule';
import { FIXED_ASSET_NOT_ACTIVE } from '../../services/fixedAssetDepreciationCancel';
import { ACCOUNT_CONTROL, ACCOUNT_INACTIVE, ACCOUNT_ROOT_TYPE, INCOME_TAX_ACCOUNT_NUMBERS } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { translateMessage } from '../../i18n/translateMessage';
import { invalidatePermissionCache } from '../../services/permissionService';
import { setPeriodLockInTx } from '../../services/periodLock';
import { systemAccounts } from '../../services/systemAccounts';
import { ACCOUNT_MAPPING_MISSING } from '../../types/systemAccounts';
import { STALE_STATUS } from '../../utils/cancelClaim';
import { PERIOD_CLOSED, PERIOD_LOCKED } from '../../utils/periodGuard';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertRegistersMatchGl, buyAsset, createRegisterWorld, mapRegisterRole, registerDifferences, type RegisterSnapshot, type RegisterWorld, depreciateFromNextMonth } from '../helpers/registerFixture';
import { assertReportsAgree, leaf, setCutoverDay } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2440;
const NEXT = Y + 1;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as never) });
});
afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});
afterEach(() => { vi.useRealTimers(); });

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

/** 10:00 WIB on a day; only the Date clock moves, so transaction timeouts keep working. */
const clockAt = (day: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day}T03:00:00Z`));
};

interface World extends RegisterWorld { next: { id: string }; actor: { userId: string; role: string } }

/** Runs `fn` in a rolled-back world on `today`, then checks the reports and the asset register at the end of both years. */
async function inWorld(today: string, fn: (tx: Tx, w: World) => Promise<void>) {
  clockAt(today);
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await depreciateFromNextMonth(tx);
      invalidatePermissionCache();
      systemAccounts.invalidateCache();
      const base = await createRegisterWorld(tx, Y);
      await mapRegisterRole(tx, 'RETAINED_EARNINGS', (await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')).id);
      const w: World = {
        ...base, next: await createFiscalYear(tx, { year: NEXT }),
        actor: await createCapUser(tx, ['doc.cancel', 'journal.control']),
      };
      const ends = [`${Y}-12-31`, `${NEXT}-12-31`];
      const before: RegisterSnapshot[] = [];
      for (const day of ends) before.push(await registerDifferences(tx, day, ['assets']));
      await fn(tx, w);
      for (const [i, day] of ends.entries()) {
        await assertReportsAgree(tx, { day, fyStart: `${day.slice(0, 4)}-01-01` });
        await assertRegistersMatchGl(tx, day, { registers: ['assets'], before: before[i] });
      }
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  }
}

/** A machine bought with its own journal, depreciated by 10 jt a month from the month after `acquired`. */
async function machine(tx: Tx, w: World, input: { acquired: string; months?: number; journalDay?: string }): Promise<FixedAsset> {
  const months = input.months ?? 10;
  const accounts = { asset: w.registers.fixedAsset, accum: w.registers.accumulated, expense: w.registers.depreciationExpense };
  const asset = await buyAsset(tx, w, accounts, { acquired: input.acquired, cost: months * 10 * JT, journalDay: input.journalDay });
  const rows = buildMonthlySchedule({ total: new Decimal(months * 10 * JT), months, firstPeriod: firstDepreciationPeriod(input.acquired, 'NEXT_MONTH') });
  await tx.depreciationEntry.createMany({ data: rows.map((r) => ({ fixedAssetId: asset.id, ...r })) });
  return asset;
}

const post = (w: World, path: string, id: string, body: unknown, as = w.actor): Promise<RouteResult> =>
  callRoute(fixedAssetsRouter, 'post', path, { params: { id }, body, ...as });
const dispose = (w: World, id: string, body: Record<string, unknown>) => post(w, '/:id/dispose', id, body);
const sell = (w: World, id: string, disposalDate: string, disposalAmount: number, over: Record<string, unknown> = {}) =>
  dispose(w, id, { disposalDate, kind: 'SALE', disposalAmount, proceedsAccountId: w.accounts.cash.id, ...over });
const scrap = (w: World, id: string, disposalDate: string, over: Record<string, unknown> = {}) =>
  dispose(w, id, { disposalDate, kind: 'SCRAP', notes: 'Rusak berat', ...over });
const cancel = (w: World, id: string, as = w.actor) => post(w, '/:id/dispose/cancel', id, { reason: 'Salah pilih aset' }, as);
const preview = (w: World, id: string, query: Record<string, string>) =>
  callRoute(fixedAssetsRouter, 'get', '/:id/dispose/preview', { params: { id }, query, ...w.actor });
const lock = (tx: Tx, w: World, lockDate: string) => setPeriodLockInTx(tx, { lockDate, reason: 'Uji pelepasan', userId: w.userId });

/** An income tax account by number (1.5.4, 1.5.5); a chart may not have it. */
const incomeTaxAccount = async (tx: Tx, accountNumber: string): Promise<string> =>
  (await tx.account.findUnique({ where: { accountNumber } })
    ?? await tx.account.create({ data: { accountNumber, name: `PPh ${accountNumber}`, accountType: 'ASSET', rootType: 'ASSET' } })).id;

/** Posts the schedule rows of the months given ('2440-02'). */
async function depreciate(tx: Tx, w: World, id: string, months: string[]): Promise<void> {
  for (const month of months) {
    const { id: entryId } = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: id, periodDate: new Date(`${month}-01`) } });
    const r = await post(w, '/:id/depreciate', id, { entryId });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
}
const postedMonths = async (tx: Tx, id: string) =>
  (await tx.depreciationEntry.findMany({ where: { fixedAssetId: id, isPosted: true }, orderBy: { seq: 'asc' } })).map((e) => e.periodDate.toISOString().slice(0, 7));
const linesOf = async (tx: Tx, journalId: string) =>
  (await tx.journalItem.findMany({ where: { journalEntryId: journalId } })).map((i) => [i.accountId, Number(i.debit), Number(i.credit)]);

/** Ledger balances in jt at the end of a day: asset, accumulated, gain/loss (loss positive), cash, depreciation expense. */
async function gl(tx: Tx, w: World, asOf = `${NEXT}-12-31`): Promise<number[]> {
  const ids = [w.registers.fixedAsset, w.registers.accumulated, w.registers.disposal, w.accounts.cash, w.registers.depreciationExpense].map((a) => a.id);
  const balances = await accountBalancesAsOf(tx, asOf, { accountIds: ids });
  return ids.map((id) => Number(balances.get(id)?.balance ?? 0) / JT);
}
const investing = async (): Promise<number> => {
  const r = await callRoute(reportsRouter, 'get', '/cash-flow', { query: { startDate: `${Y}-07-01`, endDate: `${Y}-07-31` } });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return Number(r.body.investing);
};

d('disposal journal', () => {
  it('acceptance E8-R3: sold for 50 jt (gain 10), taken back, sold for 30 jt (loss 10), scrapped (loss 40)', async () => {
    await inWorld(`${Y}-07-20`, async (tx, w) => {
      const { id, assetNumber } = await machine(tx, w, { acquired: `${Y}-01-15` });
      await depreciate(tx, w, id, [2, 3, 4, 5].map((m) => `${Y}-0${m}`));
      const flowBefore = await investing();
      const D = `${Y}-07-10`;

      // June and July (the month of the disposal) are posted with it: 40 + 20 = 60 jt.
      const ask = { disposalDate: D, disposalAmount: String(50 * JT) };
      const seen = await preview(w, id, { ...ask, proceedsAccountId: w.accounts.cash.id });
      expect(seen.status, JSON.stringify(seen.body)).toBe(200);
      expect(seen.body).toMatchObject({
        assetNumber, acquisitionCost: 100 * JT, accumulatedDepreciation: 60 * JT, bookValue: 40 * JT, gainLoss: 10 * JT,
        items: [{ journalDate: `${Y}-06-01` }, { journalDate: `${Y}-07-01` }], skippedItems: [], neverChargedAmount: 0, needsAcknowledge: false,
      });
      expect(seen.body.warnings).toEqual([expect.stringContaining('Pasal 16D'), expect.stringContaining('PPh final 2,5%')]);
      expect(translateMessage(seen.body.warnings[0], 'en')).toContain('Article 16D');
      expect(await postedMonths(tx, id)).toHaveLength(4);
      // Without an account yet the line is shown without one.
      expect((await preview(w, id, ask)).body.lines[0]).toEqual({ accountId: null, accountNumber: null, accountName: null, debit: 50 * JT, credit: 0 });

      const sold = await sell(w, id, D, 50 * JT, { buyerPartyId: w.customer.id });
      expect(sold.status, JSON.stringify(sold.body)).toBe(200);
      expect(sold.body).toMatchObject({ success: true, id, entryNumber: `JV-${Y}07-0001`, gainLoss: 10 * JT, items: [{ entryNumber: `DEP-${Y}06-0001` }, { entryNumber: `DEP-${Y}07-0001` }] });
      const expected = [
        [w.accounts.cash.id, 50 * JT, 0], [w.registers.accumulated.id, 60 * JT, 0], [w.registers.fixedAsset.id, 0, 100 * JT], [w.registers.disposal.id, 0, 10 * JT],
      ];
      expect(await linesOf(tx, sold.body.journalEntryId)).toEqual(expect.arrayContaining(expected));
      expect(seen.body.lines.map((l: { accountId: string; debit: number; credit: number }) => [l.accountId, l.debit, l.credit])).toEqual(expected);
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: sold.body.journalEntryId } }))
        .toMatchObject({ sourceType: 'SYSTEM_DOC', sourceKey: `ASSET_DISPOSAL:${id}`, date: new Date(D) });
      expect(await gl(tx, w)).toEqual([0, 0, -10, 50, 60]);
      expect((await investing()) - flowBefore).toBe(50 * JT);
      await assertReportsAgree(tx, { day: `${Y}-07-31`, fyStart: `${Y}-01-01` });

      const detail = (await callRoute(fixedAssetsRouter, 'get', '/:id', { params: { id } })).body;
      expect(detail).toMatchObject({
        status: 'Disposed', disposalKind: 'SALE', disposalJournalEntry: { entryNumber: `JV-${Y}07-0001` }, proceedsAccount: { id: w.accounts.cash.id }, buyerParty: { id: w.customer.id },
      });
      expect(Number(detail.disposalAmount)).toBe(50 * JT);
      expect((await sell(w, id, D, 50 * JT)).body.code).toBe(FIXED_ASSET_NOT_ACTIVE);
      // A buyer is kept: deleting the party only deactivates it.
      expect((await callRoute(partiesRouter, 'delete', '/:id', { params: { id: w.customer.id }, ...w.actor })).body).toMatchObject({ deactivated: true });
      const july = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: id, isPosted: true }, orderBy: { seq: 'desc' } });
      const unpost = await callRoute(fixedAssetsRouter, 'post', '/:id/depreciation/:entryId/cancel', { params: { id, entryId: july.id }, body: {}, ...w.actor });
      expect(unpost).toMatchObject({ status: 400, body: { code: FIXED_ASSET_NOT_ACTIVE } });
      expect(unpost.body.error).toContain('Batalkan pelepasannya dulu');

      expect((await cancel(w, id, await createCapUser(tx, []))).status).toBe(403);
      const back = await cancel(w, id);
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect((await cancel(w, id)).body.code).toBe(STALE_STATUS);
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: sold.body.journalEntryId } }))
        .toMatchObject({ status: 'Cancelled', cancelledById: w.actor.userId, cancelReason: 'Salah pilih aset' });
      expect(await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: 'Active', disposalDate: null, disposalAmount: null, disposalJournalEntryId: null, disposalKind: null,
        proceedsAccountId: null, buyerPartyId: null, disposalNotes: null,
      });
      expect(await gl(tx, w)).toEqual([100, -60, 0, 0, 60]);
      expect(await investing()).toBe(flowBefore);

      const loss = await sell(w, id, D, 30 * JT);
      expect(loss.body).toMatchObject({ gainLoss: -10 * JT, items: [] });
      expect(await gl(tx, w)).toEqual([0, 0, 10, 30, 60]);
      await cancel(w, id);

      const scrapped = await scrap(w, id, D);
      expect(scrapped.body).toMatchObject({ gainLoss: -40 * JT, warnings: [] });
      expect(await gl(tx, w)).toEqual([0, 0, 40, 0, 60]);
    });
  }, 120_000);

  it('refuses what the books cannot take, and writes nothing', async () => {
    await inWorld(`${Y}-07-20`, async (tx, w) => {
      const { id } = await machine(tx, w, { acquired: `${Y}-01-15` });
      await depreciate(tx, w, id, [2, 3, 4, 5].map((m) => `${Y}-0${m}`));
      await mapRegisterRole(tx, 'AR', w.accounts.receivable.id);
      // Another asset on accounts no role maps, and the asset accounts that are no register.
      const [heavy, heavyDep, allowance] = [await leaf(tx, 'ALAT', 'ASSET'), await leaf(tx, 'AKUM-ALAT', 'ASSET'), await leaf(tx, 'CADANGAN', 'ASSET')];
      await buyAsset(tx, w, { asset: heavy, accum: heavyDep, expense: w.registers.depreciationExpense }, { acquired: `${Y}-01-15`, cost: 200 * JT });
      await mapRegisterRole(tx, 'ALLOWANCE_DOUBTFUL', allowance.id);
      const incomeTax = [];
      for (const number of INCOME_TAX_ACCOUNT_NUMBERS) incomeTax.push(await incomeTaxAccount(tx, number));
      const journals = await tx.journalEntry.count();
      const D = `${Y}-07-10`;
      const refused = async (body: Record<string, unknown>, code: string | undefined, text = '') => {
        const r = await dispose(w, id, { disposalDate: D, kind: 'SCRAP', notes: 'Rusak', ...body });
        expect(r.status, JSON.stringify(r.body)).toBe(400);
        expect(r.body.code).toBe(code);
        expect(JSON.stringify(r.body)).toContain(text);
        if (code) expect(translateMessage(r.body.error, 'en')).not.toMatch(/ (yang|akun|tidak|belum) /);
      };

      await refused({ disposalDate: `${Y}-03-10` }, DISPOSAL_BEFORE_POSTED_DEPRECIATION, `${Y}-04, ${Y}-05`);
      await refused({ disposalDate: `${Y}-01-14` }, DISPOSAL_DATE_INVALID, `${Y}-01-15`);
      await refused({ disposalDate: `${Y}-07-21` }, DISPOSAL_DATE_INVALID, 'belum tiba');
      await refused({ disposalDate: `${Y}-02-31` }, undefined, 'YYYY-MM-DD');
      await refused({ kind: undefined }, undefined, 'Jenis pelepasan'); // the old client: date and 0 only
      await refused({ kind: 'SALE', disposalAmount: 0 }, DISPOSAL_INPUT_INVALID, 'Nilai jual wajib');
      await refused({ kind: 'SALE', disposalAmount: JT }, DISPOSAL_INPUT_INVALID, 'Akun hasil pelepasan');
      await refused({ kind: 'LOST', notes: ' ' }, DISPOSAL_INPUT_INVALID, 'Keterangan');
      await refused({ buyerPartyId: '00000000-0000-4000-8000-000000000000' }, DISPOSAL_INPUT_INVALID, 'Pembeli');
      const into = (accountId: string) => ({ kind: 'SALE', disposalAmount: JT, proceedsAccountId: accountId });
      await refused(into(w.accounts.receivable.id), ACCOUNT_CONTROL, 'Piutang Usaha');
      await refused(into(w.registers.guarantee.id), ACCOUNT_CONTROL, 'Uang Jaminan');
      await refused(into(w.registers.accumulated.id), ACCOUNT_CONTROL, 'Akumulasi Penyusutan');
      await refused(into(heavy.id), ACCOUNT_CONTROL, 'Aset Tetap');
      await refused(into(heavyDep.id), ACCOUNT_CONTROL, 'Akumulasi Penyusutan');
      await refused(into(allowance.id), ACCOUNT_CONTROL, 'Cadangan Kerugian Piutang');
      for (const id of incomeTax) await refused(into(id), ACCOUNT_CONTROL, 'Pajak Penghasilan');
      await refused(into(w.accounts.revenue.id), ACCOUNT_ROOT_TYPE);

      const picker = await callRoute(coaRouter, 'get', '/flat', { query: { rule: 'disposal_proceeds' }, ...w.actor });
      const offered = new Set(picker.body.map((a: { id: string }) => a.id));
      expect([w.accounts.cash, w.accounts.receivable, w.registers.fixedAsset, w.accounts.revenue].map((a) => offered.has(a.id))).toEqual([true, false, false, false]);
      expect([heavy.id, heavyDep.id, allowance.id, ...incomeTax].filter((a) => offered.has(a))).toEqual([]);

      // Nothing is due by 20 May, so only the disposal journal uses these accounts: preview and disposal refuse alike.
      for (const [accountId, named] of [[w.registers.disposal.id, 'Laba/Rugi Pelepasan Aset'], [w.registers.accumulated.id, 'IT-RF AKUMULASI'], [w.registers.fixedAsset.id, 'IT-RF ASET']]) {
        await tx.account.update({ where: { id: accountId }, data: { isActive: false } });
        const seen = await preview(w, id, { disposalDate: `${Y}-05-20` });
        expect(seen, named).toMatchObject({ status: 400, body: { code: ACCOUNT_INACTIVE, error: expect.stringContaining(named) } });
        await refused({ disposalDate: `${Y}-05-20` }, ACCOUNT_INACTIVE, named);
        await tx.account.update({ where: { id: accountId }, data: { isActive: true } });
      }

      await tx.systemAccountMapping.deleteMany({ where: { role: 'ASSET_DISPOSAL_GAIN_LOSS' } });
      await refused({}, ACCOUNT_MAPPING_MISSING, 'Laba/Rugi Pelepasan Aset');
      await tx.fixedAsset.update({ where: { id }, data: { acquisitionSource: 'LEGACY', acquisitionJournalEntryId: null } });
      await refused({}, ASSET_LEGACY_UNCONFIRMED, 'Pastikan aset ini dulu');
      expect((await preview(w, id, { disposalDate: D })).body.code).toBe(ASSET_LEGACY_UNCONFIRMED);
      expect((await scrap(w, '00000000-0000-4000-8000-000000000000', D)).status).toBe(404);

      expect(await tx.journalEntry.count()).toBe(journals);
      expect(await postedMonths(tx, id)).toHaveLength(4);

      // Disposed of before disposals were posted: nothing to void. (Put back, so the register check below holds.)
      await tx.fixedAsset.update({ where: { id }, data: { status: 'Disposed', disposalDate: new Date(D) } });
      expect((await cancel(w, id)).body.code).toBe(DISPOSAL_JOURNAL_MISSING);
      await tx.fixedAsset.update({ where: { id }, data: { status: 'Active', disposalDate: null } });
    });
  }, 120_000);
});

d('months that were not posted in time', () => {
  it('a closed and a missing year: 409 with the amount until acknowledged, or caught up first', async () => {
    await inWorld(`${NEXT}-03-20`, async (tx, w) => {
      // Nov-Dec 2439 have no fiscal year, 2440 is closed, Jan-Mar 2441 can be posted.
      const input = { acquired: `${Y - 1}-10-15`, months: 20, journalDay: `${Y}-01-01` };
      const [a, b] = [await machine(tx, w, input), await machine(tx, w, input)];
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: new Date() } });
      const D = `${NEXT}-03-10`;

      const seen = await preview(w, a.id, { disposalDate: D });
      expect(seen.body).toMatchObject({ needsAcknowledge: true, neverChargedAmount: 140 * JT, accumulatedDepreciation: 30 * JT, bookValue: 170 * JT, gainLoss: -170 * JT });
      expect(seen.body.items).toHaveLength(3);
      expect(seen.body.skippedItems).toHaveLength(14);
      expect(seen.body.skippedItems[0]).toMatchObject({ code: DEPRECIATION_PERIOD_CLOSED });
      const held = await scrap(w, a.id, D);
      expect(held).toMatchObject({ status: 409, body: { code: DISPOSAL_HAS_ARREARS } });
      expect(held.body.error).toContain('14 bulan penyusutan');
      expect(held.body.error).toContain('Rp 140.000.000');
      expect(await postedMonths(tx, a.id)).toEqual([]);

      const done = await scrap(w, a.id, D, { acknowledgeUnposted: true });
      expect(done.body).toMatchObject({ success: true, gainLoss: -170 * JT, neverChargedAmount: 140 * JT });
      expect(await postedMonths(tx, a.id)).toEqual([1, 2, 3].map((m) => `${NEXT}-0${m}`));
      expect(await gl(tx, w)).toEqual([200, 0, 170, 0, 30]);

      const late = await tx.depreciationEntry.findMany({ where: { fixedAssetId: b.id, periodDate: { lt: new Date(`${NEXT}-01-01`) } } });
      const caughtUp = await post(w, '/:id/depreciation/arrears', b.id, { entryIds: late.map((e) => e.id), reason: 'Sebelum dilepas', confirmNotInOpening: true });
      expect(caughtUp.status, JSON.stringify(caughtUp.body)).toBe(200);
      // Caught up on 1 January 2441, so the disposal needs no acknowledgement.
      expect((await scrap(w, b.id, `${NEXT}-03-01`)).body).toMatchObject({ gainLoss: -30 * JT, neverChargedAmount: 0 });
      expect(await gl(tx, w)).toEqual([0, 0, 200, 0, 60]);
    });
  }, 120_000);

  it('a locked month goes to the first open day; a year locked to its end refuses; months before the cut-over are asked about', async () => {
    await inWorld(`${NEXT}-01-20`, async (tx, w) => {
      const a = await machine(tx, w, { acquired: `${Y}-01-15` });
      const b = await machine(tx, w, { acquired: `${Y}-11-15` });
      const c = await machine(tx, w, { acquired: `${Y}-10-15` });

      await lock(tx, w, `${Y}-02-29`); // February left unposted
      const sold = await sell(w, a.id, `${Y}-03-10`, 80 * JT);
      expect(sold.body).toMatchObject({ success: true, gainLoss: 0, items: [{ journalDate: `${Y}-03-01` }, { journalDate: `${Y}-03-01` }] });
      expect(await linesOf(tx, sold.body.journalEntryId)).toHaveLength(3);

      await lock(tx, w, `${Y}-12-31`);
      const yearEnd = await scrap(w, b.id, `${NEXT}-01-10`, { acknowledgeUnposted: true });
      expect(yearEnd).toMatchObject({ status: 400, body: { code: PERIOD_LOCKED } });
      expect(yearEnd.body.error).toContain('memundurkan kunci');
      expect((await scrap(w, b.id, `${Y}-12-20`)).body.code).toBe(PERIOD_LOCKED);
      expect(await postedMonths(tx, b.id)).toEqual([]);

      await lock(tx, w, `${Y}-10-31`);
      await setCutoverDay(tx, `${Y}-12-01`);
      const asked = await scrap(w, c.id, `${NEXT}-01-10`);
      expect(asked).toMatchObject({ status: 409, body: { code: DISPOSAL_HAS_ARREARS } });
      expect(asked.body.error).toContain(`1 bulan penyusutan (${Y}-11)`);
      expect(asked.body.error).toContain('saldo awal akumulasi penyusutan');
      expect((await preview(w, c.id, { disposalDate: `${NEXT}-01-10` })).body.skippedItems).toMatchObject([{ code: DEPRECIATION_MAY_BE_IN_OPENING }]);
    });
  }, 120_000);

  it('a closed year takes neither a disposal nor its cancel, and keeps no depreciation of the refused one', async () => {
    await inWorld(`${NEXT}-02-20`, async (tx, w) => {
      const [a, b] = [await machine(tx, w, { acquired: `${Y}-01-15` }), await machine(tx, w, { acquired: `${Y}-01-15` })];
      expect((await scrap(w, a.id, `${Y}-04-10`)).status).toBe(200);
      const before = await gl(tx, w);
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: new Date() } });

      expect((await scrap(w, b.id, `${Y}-04-10`, { acknowledgeUnposted: true })).body.code).toBe(PERIOD_CLOSED);
      expect((await cancel(w, a.id)).body.code).toBe(PERIOD_CLOSED);
      expect((await tx.fixedAsset.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('Disposed');
      expect(await postedMonths(tx, b.id)).toEqual([]);
      expect(await gl(tx, w)).toEqual(before);
    });
  }, 120_000);
});

d('parallel disposals (committed rows)', () => {
  it('two disposals of one asset: one journal; a disposal next to a depreciation of the same accounts: no deadlock', async () => {
    clockAt(`${Y}-02-20`);
    state.client = prisma;
    const client = prisma as unknown as Tx;
    const user = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true } });
    const as = { userId: user.id };
    const fy = await createFiscalYear(client, { year: Y });
    const key = Date.now().toString(36);
    const account = (rootType: 'ASSET' | 'EXPENSE', n: number) =>
      prisma.account.create({ data: { name: `IT-A3P ${n}`, accountNumber: `IT-A3P-${n}-${key}`, accountType: rootType, rootType } });
    const [cost, expense, accum, cash] = [await account('ASSET', 1), await account('EXPENSE', 2), await account('ASSET', 3), await account('ASSET', 4)];
    const assetIds: string[] = [];
    try {
      for (let i = 0; i < 9; i += 1) {
        // Bought in December 2439, so January and February are both due on the day of the disposal.
        const { id } = await prisma.fixedAsset.create({ data: {
          assetNumber: `IT-A3P-${i}-${key}`, name: `IT-A3P ${i}`, category: 'IT-A3P', acquisitionDate: new Date(`${Y - 1}-12-15`), acquisitionCost: 100 * JT,
          usefulLifeMonths: 10, bookValue: 100 * JT, acquisitionSource: 'NEW_JOURNAL', assetAccountId: cost.id, depreciationAccountId: expense.id,
          accumulatedDepAccountId: accum.id, fiscalYearId: fy.id, createdBy: user.id,
          depreciationEntries: { create: buildMonthlySchedule({ total: new Decimal(100 * JT), months: 10, firstPeriod: `${Y}-01` }) },
        } });
        assetIds.push(id);
      }
      // Sold at book value (100 - 20), so nothing is booked on the shared gain/loss account.
      const body = { disposalDate: `${Y}-02-10`, kind: 'SALE', disposalAmount: 80 * JT, proceedsAccountId: cash.id };
      const sellIt = (i: number) => callRoute(fixedAssetsRouter, 'post', '/:id/dispose', { params: { id: assetIds[i] }, body, ...as });

      const twice = await Promise.all([sellIt(0), sellIt(0)]);
      expect(twice.map((r) => r.status).sort(), JSON.stringify(twice.map((r) => r.body))).toEqual([200, 400]);
      expect(twice.find((r) => r.status === 400)!.body.code).toBe(FIXED_ASSET_NOT_ACTIVE);
      expect(await prisma.journalEntry.count({ where: { fiscalYearId: fy.id } })).toBe(3);

      const feb = async (i: number) => {
        const rows = await prisma.depreciationEntry.findMany({ where: { fixedAssetId: assetIds[i] }, orderBy: { seq: 'asc' }, take: 2 });
        for (const { id: entryId } of rows) {
          const r = await callRoute(fixedAssetsRouter, 'post', '/:id/depreciate', { params: { id: assetIds[i] }, body: { entryId }, ...as });
          if (r.status !== 200) return r;
        }
        return { status: 200, body: null };
      };
      const mixed = await Promise.all([sellIt(1), feb(5), sellIt(2), feb(6), sellIt(3), feb(7), sellIt(4), feb(8)]);
      expect(mixed.map((r) => r.status), JSON.stringify(mixed.map((r) => r.body?.error))).toEqual(Array(8).fill(200));

      const journals = await prisma.journalEntry.findMany({ where: { fiscalYearId: fy.id } });
      expect(journals).toHaveLength(5 * 3 + 4 * 2);
      expect(new Set(journals.map((j) => j.entryNumber)).size).toBe(journals.length);
      const balance = async (id: string) => Number((await prisma.account.findUniqueOrThrow({ where: { id } })).balance) / JT;
      expect(await Promise.all([cost, accum, expense, cash].map((a) => balance(a.id)))).toEqual([-500, -80, 180, 400]);
    } finally {
      await prisma.fixedAsset.deleteMany({ where: { id: { in: assetIds } } });
      await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: fy.id } } });
      await prisma.journalEntry.deleteMany({ where: { fiscalYearId: fy.id } });
      await prisma.account.deleteMany({ where: { id: { in: [cost.id, expense.id, accum.id, cash.id] } } });
      await prisma.fiscalYear.delete({ where: { id: fy.id } });
      state.client = null;
    }
  }, 120_000);
});
