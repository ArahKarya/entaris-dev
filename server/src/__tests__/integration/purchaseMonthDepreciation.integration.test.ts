/**
 * Step 12, lane L5: assets depreciated from the month of their purchase (owner answer 31), the taxes named
 * at a disposal (33) and the report of gains and losses on disposals (32). Every test runs in a transaction that is
 * rolled back; afterwards the reports agree and the asset register equals the ledger at both year ends.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fixedAssetsRouter from '../../routes/fixedAssets';
import reportsRouter from '../../routes/reports';
import { ACQUISITION_JOURNAL_TOO_LATE } from '../../services/assets/fixedAssetAcquisition';
import { assetRegisterAsOf } from '../../services/assets/assetRegisterAsOf';
import { disposalExportRows, disposalReport } from '../../services/assets/disposalReport';
import {
  DISPOSAL_FINAL_TAX, DISPOSAL_FINAL_TAX_UNKNOWN, DISPOSAL_VAT_PKP, DISPOSAL_VAT_UNSET,
} from '../../services/assets/disposalWarnings';
import { cancelDisposalInTx, disposeFixedAssetInTx } from '../../services/assets/fixedAssetDisposal';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { invalidatePermissionCache } from '../../services/permissionService';
import { systemAccounts } from '../../services/systemAccounts';
import { cancelTrail } from '../../utils/cancelClaim';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertRegistersMatchGl, createRegisterWorld, mapRegisterRole, registerDifferences, type RegisterWorld } from '../helpers/registerFixture';
import { assertReportsAgree, leaf, postReportJournal } from '../helpers/reportFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2676;
const NEXT = Y + 1;
const JT = 1_000_000;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(() => {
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

interface World extends RegisterWorld { actor: { userId: string; role: string } }

const setCompany = (tx: Tx, data: Omit<Prisma.CompanySettingsUncheckedCreateInput, 'companyName' | 'slug'>) =>
  tx.companySettings.upsert({ where: { slug: 'default' }, update: data, create: { slug: 'default', companyName: '', ...data } });

/** 10:00 WIB on `today`; `from` = the company's start date of the new rule. */
async function inWorld(today: string, from: string | null, fn: (tx: Tx, w: World) => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${today}T03:00:00Z`));
  const reset = () => { invalidatePermissionCache(); systemAccounts.invalidateCache(); };
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      reset();
      await setCompany(tx, { purchaseMonthDepreciationFrom: from ? new Date(from) : null, taxStatus: null, cutoverDate: null });
      const base = await createRegisterWorld(tx, Y);
      await createFiscalYear(tx, { year: NEXT });
      await mapRegisterRole(tx, 'RETAINED_EARNINGS', (await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')).id);
      const ends = [`${Y}-12-31`, `${NEXT}-12-31`];
      const before = [await registerDifferences(tx, ends[0]!, ['assets']), await registerDifferences(tx, ends[1]!, ['assets'])];
      await fn(tx, { ...base, actor: await createCapUser(tx, ['doc.cancel', 'journal.control']) });
      for (const [i, day] of ends.entries()) {
        await assertRegistersMatchGl(tx, day, { registers: ['assets'], before: before[i] });
        await assertReportsAgree(tx, { day, fyStart: `${day.slice(0, 4)}-01-01` });
      }
      throw new RollbackSentinel();
    }, { timeout: 180_000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  } finally {
    state.tx = null;
    reset();
  }
}

const register = (w: World, acquisitionDate: string, over: Record<string, unknown> = {}): Promise<RouteResult> => callRoute(fixedAssetsRouter, 'post', '/', {
  ...w.actor,
  body: {
    name: 'IT-12L5 Mesin', category: 'IT-12L5', acquisitionDate, acquisitionCost: 24 * JT, usefulLifeMonths: 48,
    assetAccountId: w.registers.fixedAsset.id, depreciationAccountId: w.registers.depreciationExpense.id, accumulatedDepAccountId: w.registers.accumulated.id,
    acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id, ...over,
  },
});
const ok = (r: RouteResult, status = 200): RouteResult['body'] => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
};
const bought = async (w: World, day: string, over: Record<string, unknown> = {}): Promise<string> => ok(await register(w, day, over), 201).id;
const scheduleOf = async (tx: Tx, fixedAssetId: string) =>
  (await tx.depreciationEntry.findMany({ where: { fixedAssetId }, orderBy: { seq: 'asc' }, include: { journalEntry: true } })).map((e) => ({
    id: e.id, month: e.periodDate.toISOString().slice(0, 7), amount: Number(e.amount), journalDay: e.journalEntry?.date.toISOString().slice(0, 10) ?? null,
  }));
const runMonth = async (w: World, month: string) => ok(await callRoute(fixedAssetsRouter, 'post', '/depreciate-bulk', { ...w.actor, body: { month } }));
const dispose = (w: World, id: string, body: Record<string, unknown>) =>
  callRoute(fixedAssetsRouter, 'post', '/:id/dispose', { ...w.actor, params: { id }, body });
const sell = async (w: World, id: string, disposalDate: string, disposalAmount: number, over: Record<string, unknown> = {}) =>
  ok(await dispose(w, id, { disposalDate, kind: 'SALE', disposalAmount, proceedsAccountId: w.accounts.cash.id, ...over }));
const cancelDisposal = async (w: World, id: string) =>
  ok(await callRoute(fixedAssetsRouter, 'post', '/:id/dispose/cancel', { ...w.actor, params: { id }, body: { reason: 'Salah pilih' } }));
const report = async (w: World, query: Record<string, string>) => ok(await callRoute(fixedAssetsRouter, 'get', '/disposals', { ...w.actor, query }));

const glOn = async (tx: Tx, accountId: string, day: string) =>
  Number((await accountBalancesAsOf(tx, day, { accountIds: [accountId] })).get(accountId)?.balance ?? 0);

d('depreciation from the purchase month (31)', () => {
  it('bought 15 March: 48 rows from March, March journalled on the 15th, register = ledger on 1, 14, 15 and 31 March', async () => {
    await inWorld(`${Y}-04-20`, `${Y}-01-01`, async (tx, w) => {
      const id = await bought(w, `${Y}-03-15`);
      expect((await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).depreciationStart).toBe('PURCHASE_MONTH');
      const rows = await scheduleOf(tx, id);
      expect([rows.length, rows[0]!.month, rows[0]!.amount, rows[47]!.month]).toEqual([48, `${Y}-03`, 500_000, `${Y + 4}-02`]);

      expect(await runMonth(w, `${Y}-03`)).toMatchObject({ posted: 1, skipped: 0, items: [{ journalDate: `${Y}-03-15` }] });
      expect(await runMonth(w, `${Y}-04`)).toMatchObject({ posted: 1, skipped: 0, items: [{ journalDate: `${Y}-04-01` }] });
      expect((await scheduleOf(tx, id)).slice(0, 3).map((r) => r.journalDay)).toEqual([`${Y}-03-15`, `${Y}-04-01`, null]);
      const seen = [];
      for (const day of [`${Y}-03-01`, `${Y}-03-14`, `${Y}-03-15`, `${Y}-03-31`, `${Y}-04-01`]) {
        const { accounts } = await assetRegisterAsOf(tx, day);
        const on = (accountId: string) => accounts.find((r) => r.accountId === accountId);
        const register = [Number(on(w.registers.fixedAsset.id)?.cost ?? 0), Number(on(w.registers.accumulated.id)?.accumulated ?? 0)];
        expect([await glOn(tx, w.registers.fixedAsset.id, day), 0 - (await glOn(tx, w.registers.accumulated.id, day))], day).toEqual(register);
        seen.push(register);
      }
      expect(seen).toEqual([[0, 0], [0, 0], [24 * JT, 500_000], [24 * JT, 500_000], [24 * JT, JT]]);
    });
  });

  it('the start date decides by the day of purchase, also for an older purchase registered later; an existing asset keeps its rule', async () => {
    await inWorld(`${Y}-05-20`, `${Y}-04-01`, async (tx, w) => {
      const old = await bought(w, `${Y}-03-31`);
      const first = await bought(w, `${Y}-04-01`);
      const late = await bought(w, `${Y}-02-10`);
      const firstMonth = async (id: string) => (await scheduleOf(tx, id))[0]!.month;
      expect([await firstMonth(old), await firstMonth(first), await firstMonth(late)]).toEqual([`${Y}-04`, `${Y}-04`, `${Y}-03`]);
      await setCompany(tx, { purchaseMonthDepreciationFrom: null });
      expect([await firstMonth(late), (await tx.fixedAsset.findUniqueOrThrow({ where: { id: late } })).depreciationStart]).toEqual([`${Y}-03`, 'NEXT_MONTH']);
    });
  });

  it('a linked journal later in the purchase month is accepted and dates that month; one of the next month is refused', async () => {
    await inWorld(`${Y}-05-20`, null, async (tx, w) => {
      const purchase = async (at: string) => (await postReportJournal(tx, w, {
        at, lines: [{ accountId: w.registers.fixedAsset.id, debit: 24 * JT }, { accountId: w.accounts.cash.id, credit: 24 * JT }],
      })).journal.id;
      const link = (acquired: string, acquisitionJournalEntryId: string) => register(w, acquired, { acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId, counterAccountId: undefined });
      const april = await purchase(`${Y}-04-01`);
      const refused = await link(`${Y}-03-15`, april);
      expect(refused).toMatchObject({ status: 400, body: { code: ACQUISITION_JOURNAL_TOO_LATE } });
      expect(refused.body.error).toContain(`sesudah bulan pertama penyusutan aset ini (${Y}-03)`);
      const { id } = ok(await link(`${Y}-03-15`, await purchase(`${Y}-03-28`)), 201);
      expect(await runMonth(w, `${Y}-03`)).toMatchObject({ posted: 1, items: [{ journalDate: `${Y}-03-28` }] });
      expect((await scheduleOf(tx, id))[0]).toMatchObject({ month: `${Y}-03`, journalDay: `${Y}-03-28` });
      // The refused purchase is registered under its own month, so register and ledger agree again.
      ok(await link(`${Y}-04-01`, april), 201);
    });
  });

  it('the month of the sale is a full month: sold 10 June takes June, bought and sold in one month takes one month', async () => {
    await inWorld(`${NEXT}-06-20`, null, async (tx, w) => {
      const id = await bought(w, `${Y}-03-15`);
      // 16 months of 500,000 (March to June of the next year); book value 16,000,000 sold for 15,000,000.
      expect(await sell(w, id, `${NEXT}-06-10`, 15 * JT)).toMatchObject({ accumulatedDepreciation: 8 * JT, bookValue: 16 * JT, gainLoss: -JT });
      const posted = (await scheduleOf(tx, id)).filter((r) => r.journalDay);
      expect([posted.length, posted[15]]).toEqual([16, expect.objectContaining({ month: `${NEXT}-06`, journalDay: `${NEXT}-06-01` })]);

      const short = await bought(w, `${NEXT}-05-05`);
      expect(await sell(w, short, `${NEXT}-05-25`, 24 * JT)).toMatchObject({ accumulatedDepreciation: 500_000, gainLoss: 500_000 });
      expect((await scheduleOf(tx, short)).filter((r) => r.journalDay).map((r) => r.journalDay)).toEqual([`${NEXT}-05-05`]);
    });
  });
});

d('taxes named at a disposal (33)', () => {
  it('PKP, not PKP, land or building, not known; the proof is stored and leaves with a cancelled disposal', async () => {
    await inWorld(`${Y}-06-20`, null, async (tx, w) => {
      const id = await bought(w, `${Y}-03-15`);
      const mark = async (isLandOrBuilding: boolean | null) =>
        ok(await callRoute(fixedAssetsRouter, 'put', '/:id', { ...w.actor, params: { id }, body: { isLandOrBuilding } }));
      const warnings = async (disposalAmount = JT, disposalDate = `${Y}-06-10`): Promise<string[]> => ok(await callRoute(fixedAssetsRouter, 'get', '/:id/dispose/preview', {
        ...w.actor, params: { id }, query: { disposalDate, disposalAmount: String(disposalAmount), proceedsAccountId: w.accounts.cash.id },
      })).warnings;
      expect(await warnings()).toEqual([DISPOSAL_VAT_UNSET, DISPOSAL_FINAL_TAX_UNKNOWN]);
      await setCompany(tx, { taxStatus: 'PKP', pkpSince: new Date(`${Y}-05-01`), defaultVatPct: 11 });
      expect(await mark(false)).toMatchObject({ isLandOrBuilding: false });
      expect(await warnings()).toEqual([DISPOSAL_VAT_PKP]);
      // The status of the disposal day counts, not today's.
      expect(await warnings(JT, `${Y}-04-10`)).toEqual([]);
      await mark(true);
      expect(await warnings()).toEqual([DISPOSAL_VAT_PKP, DISPOSAL_FINAL_TAX]);
      expect(await warnings(0)).toEqual([]);
      await setCompany(tx, { taxStatus: 'NON_PKP', pkpSince: null, defaultVatPct: null });
      expect(await warnings()).toEqual([DISPOSAL_FINAL_TAX]);

      expect((await sell(w, id, `${Y}-06-10`, JT, { disposalProof: ' Invoice INV-77 ' })).warnings).toEqual([DISPOSAL_FINAL_TAX]);
      const proof = async () => (await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).disposalProof;
      expect(await proof()).toBe('Invoice INV-77');
      await cancelDisposal(w, id);
      expect(await proof()).toBeNull();
    });
  });
});

d('report of disposals (32)', () => {
  it('its net is the movement of the gain/loss account in the profit and loss of the same period; other journals are named', async () => {
    await inWorld(`${Y}-08-20`, null, async (tx, w) => {
      const [sold, lost, kept, before] = [await bought(w, `${Y}-03-15`), await bought(w, `${Y}-04-02`, { category: 'IT-12L5 Kendaraan' }), await bought(w, `${Y}-04-05`), await bought(w, `${Y}-02-01`)];
      await sell(w, before, `${Y}-06-30`, 22 * JT);
      await sell(w, sold, `${Y}-07-10`, 25 * JT);
      ok(await dispose(w, lost, { disposalDate: `${Y}-07-31`, kind: 'LOST', notes: 'Hilang di gudang' }));
      await sell(w, kept, `${Y}-07-15`, 20 * JT);
      await cancelDisposal(w, kept);

      const july = { startDate: `${Y}-07-01`, endDate: `${Y}-07-31` };
      const seen = await report(w, july);
      // Sold: 5 months, book value 21.5 jt, gain 3.5 jt. Lost: 4 months, book value and loss 22 jt.
      expect(seen.rows).toMatchObject([
        { assetId: sold, kind: 'SALE', journalDate: `${Y}-07-10`, cost: 24 * JT, accumulated: 2.5 * JT, bookValue: 21.5 * JT, proceeds: 25 * JT, gainLoss: 3.5 * JT },
        { assetId: lost, kind: 'LOST', journalDate: `${Y}-07-31`, bookValue: 22 * JT, proceeds: 0, gainLoss: -22 * JT },
      ]);
      expect(seen.totals).toMatchObject({ count: 2, gain: 3.5 * JT, loss: 22 * JT, net: -18.5 * JT });
      expect(seen.reconciliation).toEqual({ movement: -18.5 * JT, disposalsNet: -18.5 * JT, difference: 0, otherEntries: [] });
      const pl = ok(await callRoute(reportsRouter, 'get', '/profit-loss', { ...w.actor, query: july }));
      expect(pl.expense.find((a: { id: string }) => a.id === w.registers.disposal.id).balance).toBe(-seen.totals.net);

      await postReportJournal(tx, w, { at: `${Y}-07-20`, narration: 'Koreksi manual', lines: [{ accountId: w.registers.disposal.id, debit: 3 * JT }, { accountId: w.accounts.cash.id, credit: 3 * JT }] });
      const cars = await report(w, { ...july, category: 'IT-12L5 Kendaraan' });
      expect([cars.rows.length, cars.totals.net]).toEqual([1, -22 * JT]);
      expect(cars.reconciliation).toMatchObject({ movement: -21.5 * JT, disposalsNet: -18.5 * JT, difference: -3 * JT, otherEntries: [{ narration: 'Koreksi manual', date: `${Y}-07-20`, amount: -3 * JT }] });
      expect((await report(w, { ...july, kind: 'SCRAP' })).rows).toEqual([]);
      expect(await callRoute(fixedAssetsRouter, 'get', '/disposals', { ...w.actor, query: { kind: 'GIFT' } })).toMatchObject({ status: 400 });
    });
  });

  // Design J7: cost 100, accumulated 60, sold for 50, the money booked as income on the day of the sale. Gain 10.
  it('a catch-up of a sale whose money was booked before shows the true gain, wherever the journal puts it', async () => {
    await inWorld(`${Y}-09-10`, null, async (tx, w) => {
      const day = `${Y}-08-20`;
      const income = await leaf(tx, 'PENDAPATAN-LAIN', 'REVENUE', 'OTHER_INCOME', 'OPERATING');
      const caughtUp = async (bookedTo: string) => {
        const id = await bought(w, `${Y}-03-15`, { acquisitionCost: 100 * JT, usefulLifeMonths: 10 });
        await postReportJournal(tx, w, { at: day, narration: 'Terima uang truk', lines: [{ accountId: w.accounts.cash.id, debit: 50 * JT }, { accountId: bookedTo, credit: 50 * JT }] });
        await tx.fixedAsset.update({ where: { id }, data: { status: 'Disposed', disposalDate: new Date(day), disposalAmount: 50 * JT } });
        await disposeFixedAssetInTx(tx, {
          assetId: id, kind: 'SALE', disposalDate: day, proceeds: 50 * JT, actorId: w.userId, now: new Date(),
          catchUp: { journalDate: day, gainLossAccountId: bookedTo, proceedsAlreadyBooked: true },
        });
        return { id };
      };
      const august = { startDate: `${Y}-08-01`, endDate: `${Y}-08-31` };
      const figures = { bookValue: 40 * JT, proceeds: 50 * JT, gainLoss: 10 * JT };

      // The book value on the old income account: that account is left with the gain, 8.6 is not touched.
      const net = await caughtUp(income.id);
      const first = await report(w, august);
      expect(first).toMatchObject({ rows: [], elsewhere: [{ assetId: net.id, ...figures }], reconciliation: { movement: 0, disposalsNet: 0, difference: 0, otherEntries: [] } });

      // J7: the old income account gives the price back, the gain goes to 8.6.
      const split = await caughtUp(income.id);
      await cancelDisposalInTx(tx, split.id, cancelTrail(w.userId, 'Bentuk J7'), { restoreTo: { disposalDate: day, disposalAmount: 50 * JT } });
      const { journal } = await postReportJournal(tx, w, {
        at: day,
        lines: [
          { accountId: income.id, debit: 50 * JT }, { accountId: w.registers.accumulated.id, debit: 60 * JT },
          { accountId: w.registers.fixedAsset.id, credit: 100 * JT }, { accountId: w.registers.disposal.id, credit: 10 * JT },
        ],
      });
      await tx.fixedAsset.update({ where: { id: split.id }, data: { disposalJournalEntryId: journal.id, disposalKind: 'SALE' } });
      const second = await report(w, august);
      expect(second).toMatchObject({
        rows: [{ assetId: split.id, ...figures }], totals: { count: 1, gain: 10 * JT, loss: 0, net: 10 * JT },
        elsewhere: [{ assetId: net.id }], reconciliation: { movement: 10 * JT, disposalsNet: 10 * JT, difference: 0, otherEntries: [] },
      });

      // The money was booked on 8.6 itself: the price it got and gives back stand apart and cancel out.
      const same = await caughtUp(w.registers.disposal.id);
      const third = await report(w, august);
      expect(third.rows.find((r: { assetId: string }) => r.assetId === same.id)).toMatchObject(figures);
      expect(third.reconciliation).toMatchObject({ movement: 20 * JT, disposalsNet: 20 * JT, difference: 0 });
      expect(third.reconciliation.otherEntries.map((e: { amount: number }) => e.amount).sort((a: number, b: number) => a - b)).toEqual([-50 * JT, 50 * JT]);
    });
  });

  it('a difference on another account and a disposal without a journal are apart; Excel holds every part', async () => {
    await inWorld(`${Y}-08-20`, null, async (tx, w) => {
      const moved = await bought(w, `${Y}-03-15`);
      await sell(w, moved, `${Y}-07-10`, 25 * JT);
      const other = await leaf(tx, 'PELEPASAN-BARU', 'EXPENSE', 'OTHER_EXPENSE', 'OPERATING');
      await mapRegisterRole(tx, 'ASSET_DISPOSAL_GAIN_LOSS', other.id);
      const old = await bought(w, `${Y}-03-15`);
      await tx.fixedAsset.update({ where: { id: old }, data: { status: 'Disposed', disposalDate: new Date(`${Y}-07-12`), disposalKind: 'SCRAP' } });

      const july = { startDate: `${Y}-07-01`, endDate: `${Y}-07-31` };
      const seen = await report(w, july);
      expect(seen).toMatchObject({
        rows: [], totals: { count: 0, net: 0 }, elsewhere: [{ assetId: moved, gainLoss: 3.5 * JT }], unjournaled: [{ assetId: old, bookValue: 24 * JT }],
        reconciliation: { movement: 0, disposalsNet: 0, difference: 0, otherEntries: [] },
      });
      const excel = disposalExportRows(await disposalReport(tx, { start: july.startDate, end: july.endDate }), 'id');
      expect(excel.map((row) => row[row.length - 1])).toEqual(['', 'Selisih tidak di akun laba rugi pelepasan', 'Belum dijurnal', '']);
      await tx.fixedAsset.update({ where: { id: old }, data: { status: 'Active', disposalDate: null, disposalKind: null } });
    });
  });
});
