/**
 * Confirming LEGACY assets and taking a registration back (PR-10.A4c, plan step 10 §2.4, question #4),
 * fixture years 2447-2448.
 * - OPENING: a 100 jt machine with 60 jt accumulated in the opening balance becomes book value 40 jt and
 *   its schedule spreads the 40 jt; the ledger limits what is confirmed; posted months stay as they are.
 *   Disposed of afterwards, it leaves both accounts at 0 with the real gain.
 * - LINK_JOURNAL: the purchase journal carries the cost; months of a closed year are decided at once. A
 *   journal after the first depreciation is accepted only when the asset cannot be registered again.
 * - A list is all or nothing. A disposed asset is accepted from code only (step 11).
 * - Cancelling a registration voids its own journal only, frees the EAM link, and leaves the readers.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));

import fixedAssetsRouter from '../../routes/fixedAssets';
import dashboardRouter from '../../routes/dashboard/fixedAssets';
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { assetRegisterAsOf } from '../../services/assets/assetRegisterAsOf';
import { ACQUISITION_EXCEEDS_JOURNAL, ACQUISITION_JOURNAL_TOO_LATE } from '../../services/assets/fixedAssetAcquisition';
import {
  OPENING_ACCUMULATED_TOO_HIGH, OPENING_REMAINING_MONTHS_REQUIRED, createFixedAssetInTx, type FixedAssetInput,
} from '../../services/assets/fixedAssetCreate';
import { ASSET_LEGACY_UNCONFIRMED } from '../../services/assets/fixedAssetDisposal';
import {
  ASSET_NOT_LEGACY, CONFIRM_LEGACY_ASSET_ACTION, CONFIRM_LIST_TOO_LARGE, MAX_LIST_ARREARS, confirmLegacyAssetInTx,
} from '../../services/assets/fixedAssetLegacy';
import { CLOSED_MONTHS_NOT_APPLICABLE, CLOSED_MONTHS_UNDECIDED, OPENING_AFTER_CUTOVER, OPENING_EXCEEDS_LEDGER } from '../../services/assets/fixedAssetOpening';
import { postDepreciationEntriesInTx } from '../../services/assets/fixedAssetPosting';
import { CANCEL_ASSET_REGISTRATION_ACTION, FIXED_ASSET_HAS_DEPRECIATION } from '../../services/assets/fixedAssetRegistrationCancel';
import { FIXED_ASSET_NOT_ACTIVE } from '../../services/fixedAssetDepreciationCancel';
import { loadControlAccountMap } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { STALE_STATUS } from '../../utils/cancelClaim';
import { reserveDocumentNumbers } from '../../utils/documentNumber';
import { PERIOD_CLOSED } from '../../utils/periodGuard';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertReportsAgree, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, createRegisterWorld, mapRegisterRole, registerDifferences, type RegisterSnapshot, type RegisterWorld, depreciateFromNextMonth,
} from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2447;
const NEXT = Y + 1;
const JT = 1_000_000;
const CUTOVER = `${Y}-01-01`;
const YEAR_ENDS = [`${Y}-12-31`, `${NEXT}-12-31`];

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

type Actor = { userId: string; role: string };
interface World extends RegisterWorld {
  actor: Actor;
  clerk: Actor;
  retained: string;
}

/**
 * Runs `fn` on 15 March 2448 in a rolled back world with the cut-over on 1 January 2447. Afterwards the
 * reports agree and the asset register equals the GL on `matchOn`, compared with the state before.
 */
async function inWorld(fn: (tx: Tx, w: World) => Promise<void>, matchOn: readonly string[] = YEAR_ENDS) {
  const reset = () => {
    invalidatePermissionCache();
    systemAccounts.invalidateCache();
  };
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${NEXT}-03-15T03:00:00Z`));
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      await depreciateFromNextMonth(tx);
      reset();
      try {
        const base = await createRegisterWorld(tx, Y);
        const retained = (await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')).id;
        await mapRegisterRole(tx, 'RETAINED_EARNINGS', retained);
        await setCutoverDay(tx, CUTOVER);
        await createFiscalYear(tx, { year: NEXT });
        const perms = { perms: { fixed_assets: 'edit' } } as const;
        const w: World = {
          ...base, retained,
          actor: await createCapUser(tx, ['doc.cancel', 'journal.control'], perms), clerk: await createCapUser(tx, [], perms),
        };
        const before = new Map<string, RegisterSnapshot>();
        for (const day of matchOn) before.set(day, await registerDifferences(tx, day, ['assets']));
        await fn(tx, w);
        for (const day of matchOn) await assertRegistersMatchGl(tx, day, { registers: ['assets'], before: before.get(day) });
        await assertReportsAgree(tx, { day: `${NEXT}-12-31`, fyStart: `${NEXT}-01-01` });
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

const accountsOf = (w: World) => ({
  assetAccountId: w.registers.fixedAsset.id, depreciationAccountId: w.registers.depreciationExpense.id, accumulatedDepAccountId: w.registers.accumulated.id,
});
type LegacyInput = Partial<FixedAssetInput> & { acquisitionDate?: string };
/**
 * An asset as the import stored it before acquisition sources existed: LEGACY, its cost not in any journal
 * of its own. By default 100 jt, February 2444 to January 2449: 25 months from the cut-over.
 */
async function legacy(tx: Tx, w: World, { acquisitionDate = `${Y - 3}-01-10`, ...over }: LegacyInput = {}): Promise<string> {
  const [[assetNumber]] = await reserveDocumentNumbers(tx, [{ prefix: 'FA', date: new Date(), count: 1 }]);
  const { id } = await createFixedAssetInTx(tx, {
    name: 'IT-A4C Mesin', category: 'IT-A4C', acquisitionCost: 100 * JT, usefulLifeMonths: 60, salvageValue: 0, ...accountsOf(w), ...over,
  }, { assetNumber, acquisitionDay: acquisitionDate, fiscalYearId: w.fy.id, createdBy: w.userId, start: 'NEXT_MONTH' });
  expect((await tx.fixedAsset.findUniqueOrThrow({ where: { id } })).acquisitionSource).toBe('LEGACY');
  return id;
}
const post = (w: World, path: string, id: string, body: Record<string, unknown>, actor: Actor = w.actor): Promise<RouteResult> =>
  callRoute(fixedAssetsRouter, 'post', path, { ...actor, params: { id }, body });
const confirm = (w: World, id: string, over: Record<string, unknown> = {}, actor?: Actor) =>
  post(w, '/:id/confirm-legacy', id, { acquisitionSource: 'OPENING', openingAccumulated: 60 * JT, ...over }, actor);
const link = (w: World, id: string, journalId: string, over: Record<string, unknown> = {}) =>
  post(w, '/:id/confirm-legacy', id, { acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journalId, ...over });
const confirmList = (w: World, assets: Array<Record<string, unknown>>) =>
  callRoute(fixedAssetsRouter, 'post', '/confirm-legacy', { ...w.actor, body: { assets } });
const cancel = (w: World, id: string, actor?: Actor) => post(w, '/:id/cancel-registration', id, { reason: 'salah harga' }, actor);
const depreciate = async (tx: Tx, w: World, id: string, month: string) => {
  const entry = await tx.depreciationEntry.findFirstOrThrow({ where: { fixedAssetId: id, periodDate: new Date(`${month}-01T00:00:00.000Z`) } });
  const r = await post(w, '/:id/depreciate', id, { entryId: entry.id });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return entry.id;
};

/** The opening balance someone imported at the cut-over. */
const openingBalance = (tx: Tx, w: World, cost: number, accumulated: number) => postReportJournal(tx, w, { at: CUTOVER, lines: [
  { accountId: w.registers.fixedAsset.id, debit: cost },
  ...(accumulated > 0 ? [{ accountId: w.registers.accumulated.id, credit: accumulated }] : []),
  { accountId: w.accounts.capital.id, credit: cost - accumulated },
] });
/** A purchase journalled by hand, on 10 March 2447 unless `at` says otherwise. */
const purchase = async (tx: Tx, w: World, cost = 120 * JT, at = `${Y}-03-10`) => (await postReportJournal(tx, w, { at, sourceType: 'MANUAL', lines: [
  { accountId: w.registers.fixedAsset.id, debit: cost }, { accountId: w.accounts.cash.id, credit: cost },
] })).journal;
/** A LEGACY asset of that purchase: 120 jt over 60 months, 2 jt a month from April 2447. */
const bought = (tx: Tx, w: World, over: LegacyInput = {}) => legacy(tx, w, { acquisitionDate: `${Y}-03-10`, acquisitionCost: 120 * JT, ...over });

/** Depreciation charged with a journal outside the register; negative takes it back. */
const chargedByHand = (tx: Tx, w: World, at: string, amount: number) => postReportJournal(tx, w, { at, lines: [
  { accountId: w.registers.depreciationExpense.id, [amount > 0 ? 'debit' : 'credit']: Math.abs(amount) },
  { accountId: w.registers.accumulated.id, [amount > 0 ? 'credit' : 'debit']: Math.abs(amount) },
] });

const closeYear = (tx: Tx, w: World) => tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });
const scheduleOf = async (tx: Tx, id: string) => (await tx.depreciationEntry.findMany({ where: { fixedAssetId: id }, orderBy: { seq: 'asc' } }))
  .map((e) => ({ month: e.periodDate.toISOString().slice(0, 7), amount: Number(e.amount), isPosted: e.isPosted }));
const total = (rows: ReadonlyArray<{ amount: number }>) => rows.reduce((sum, r) => sum + Math.round(r.amount * 100), 0) / 100;
const glOf = async (tx: Tx, accountId: string) =>
  Number((await accountBalancesAsOf(tx, `${NEXT}-12-31`, { accountIds: [accountId] })).get(accountId)?.balance ?? 0);
const assetOf = async (tx: Tx, id: string) => {
  const a = await tx.fixedAsset.findUniqueOrThrow({ where: { id } });
  return {
    status: a.status, source: a.acquisitionSource, opening: Number(a.openingAccumulated), accumulated: Number(a.accumulatedDepreciation),
    bookValue: Number(a.bookValue), asOf: a.openingAsOf?.toISOString().slice(0, 10) ?? null, journalId: a.acquisitionJournalEntryId, gaAssetId: a.gaAssetId,
  };
};
const refused = (code: string, status = 400) => ({ status, body: { code } });
function ok(r: RouteResult, status = 200): RouteResult {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r;
}

d('confirming an old asset as an opening balance', () => {
  it('100 jt with 1.6 = 100 and 1.7 = 60 confirmed at 60: book value 40, spread over the months left, register = GL', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 100 * JT, 60 * JT);
      const id = await legacy(tx, w);
      const lastMonth = (await scheduleOf(tx, id)).at(-1)!.month;
      expect(await confirm(w, id, {}, w.clerk)).toMatchObject({ status: 403 });
      expect((await confirm(w, id, { openingAccumulated: undefined })).status).toBe(400);
      expect(await confirm(w, id, { openingAccumulated: 60 * JT + 1 })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      expect(await confirm(w, id, { remainingMonths: 12 })).toMatchObject(refused(CLOSED_MONTHS_NOT_APPLICABLE));
      expect((await assetOf(tx, id)).source).toBe('LEGACY');

      expect(ok(await confirm(w, id)).body).toMatchObject({ id, bookValue: 40 * JT, unpostedMonths: 25, openingAsOf: CUTOVER });
      expect(await assetOf(tx, id)).toEqual({
        status: 'Active', source: 'OPENING', opening: 60 * JT, accumulated: 60 * JT, bookValue: 40 * JT, asOf: CUTOVER, journalId: null, gaAssetId: null,
      });
      const rows = await scheduleOf(tx, id);
      expect([rows[0].month, rows.at(-1)!.month, rows.length, rows[0].amount]).toEqual([`${Y}-01`, lastMonth, 25, 1_600_000]);
      expect(total(rows)).toBe(40 * JT);
      // Nothing was posted.
      expect([await glOf(tx, w.registers.fixedAsset.id), await glOf(tx, w.registers.accumulated.id)]).toEqual([100 * JT, -60 * JT]);

      const audit = await tx.auditLog.findFirstOrThrow({ where: { entityId: id, action: CONFIRM_LEGACY_ASSET_ACTION } });
      expect(audit.oldValues).toMatchObject({ acquisitionSource: 'LEGACY', accumulatedDepreciation: '0.00', bookValue: '100000000.00' });
      expect((audit.oldValues as { unpostedMonths: unknown[] }).unpostedMonths).toHaveLength(60);
      expect(await confirm(w, id)).toMatchObject(refused(ASSET_NOT_LEGACY));
      await depreciate(tx, w, id, `${Y}-01`);
    });
  });

  it('sold for 50 jt once confirmed: the gain is 10 jt, not a loss of 50, and 1.6 and 1.7 end at 0', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 200 * JT, 120 * JT);
      // 60 of 60 depreciated, so nothing but the sale itself moves the figures; the other one has 25 months left.
      const [worn, running] = [await legacy(tx, w, { salvageValue: 40 * JT }), await legacy(tx, w)];
      const sell = (id: string, disposalDate: string) =>
        post(w, '/:id/dispose', id, { disposalDate, kind: 'SALE', disposalAmount: 50 * JT, proceedsAccountId: w.accounts.cash.id });
      const balances = async () => Promise.all([w.registers.fixedAsset, w.registers.accumulated, w.registers.disposal].map((a) => glOf(tx, a.id)));
      const D = `${Y}-07-10`;
      expect(await sell(worn, D)).toMatchObject(refused(ASSET_LEGACY_UNCONFIRMED));
      for (const id of [worn, running]) ok(await confirm(w, id));

      expect(ok(await sell(worn, D)).body).toMatchObject({ gainLoss: 10 * JT, items: [], neverChargedAmount: 0 });
      expect(await balances()).toEqual([100 * JT, -60 * JT, -10 * JT]);
      ok(await post(w, '/:id/dispose/cancel', worn, { reason: 'Salah harga jual' }));
      expect(await assetOf(tx, worn)).toMatchObject({ status: 'Active', source: 'OPENING', bookValue: 40 * JT });
      expect(await balances()).toEqual([200 * JT, -120 * JT, 0]);
      ok(await sell(worn, D));

      // January is charged with the sale: 38.4 jt left on the books.
      expect(ok(await sell(running, `${Y}-01-20`)).body).toMatchObject({ gainLoss: 11.6 * JT, items: [{ amount: 1.6 * JT }] });
      expect(await balances()).toEqual([0, 0, -21.6 * JT]);
    });
  });

  it('two old 100 jt machines over a 100 jt balance: the first passes, the second is refused and can be cancelled', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 100 * JT, 60 * JT);
      const [first, second] = [await legacy(tx, w), await legacy(tx, w)];
      ok(await confirm(w, first));
      expect(await confirm(w, second, { openingAccumulated: 0 })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      expect(ok(await cancel(w, second)).body).toMatchObject({ id: second, voidedJournal: null });
    });
  });

  it('posted months stay; only what is left is spread again', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 100 * JT, 60 * JT);
      const id = await legacy(tx, w);
      await depreciate(tx, w, id, `${Y}-01`);
      await depreciate(tx, w, id, `${Y}-02`);
      const posted = (await scheduleOf(tx, id)).filter((r) => r.isPosted);
      const charged = total(posted);
      // The posted months are the asset's own already: counted again, they are not in the ledger.
      expect(await confirm(w, id, { openingAccumulated: 60 * JT + charged })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      ok(await confirm(w, id));
      const rows = await scheduleOf(tx, id);
      expect(rows.filter((r) => r.isPosted)).toEqual(posted);
      const left = rows.filter((r) => !r.isPosted);
      expect([left[0].month, left.length, total(left)]).toEqual([`${Y}-03`, 23, 40 * JT - charged]);
      expect(await assetOf(tx, id)).toMatchObject({ accumulated: 60 * JT + charged, bookValue: 40 * JT - charged });
    });
  });

  it('fully depreciated: no month left; past its life with value left: the months must be given; too high and bought after the cut-over refused', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 200 * JT, 175 * JT);
      const done = await legacy(tx, w, { salvageValue: 5 * JT });
      expect(await confirm(w, done, { openingAccumulated: 96 * JT })).toMatchObject(refused(OPENING_ACCUMULATED_TOO_HIGH));
      ok(await confirm(w, done, { openingAccumulated: 95 * JT }));
      expect(await scheduleOf(tx, done)).toEqual([]);
      expect(await assetOf(tx, done)).toMatchObject({ bookValue: 5 * JT });

      const old = await legacy(tx, w, { acquisitionDate: `${Y - 10}-01-10` });
      expect(await confirm(w, old, { openingAccumulated: 80 * JT })).toMatchObject(refused(OPENING_REMAINING_MONTHS_REQUIRED));
      ok(await confirm(w, old, { openingAccumulated: 80 * JT, remainingMonths: 20 }));
      const rows = await scheduleOf(tx, old);
      expect([rows[0].month, rows.length, total(rows)]).toEqual([`${Y}-01`, 20, 20 * JT]);

      const recent = await legacy(tx, w, { acquisitionDate: `${Y}-03-10` });
      expect(await confirm(w, recent, { openingAccumulated: 0 })).toMatchObject(refused(OPENING_AFTER_CUTOVER));
      ok(await cancel(w, recent));
    });
  });

  it('closed cut-over year: the position moves to the open year and the months left behind are removed', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 100 * JT, 60 * JT);
      const id = await legacy(tx, w);
      await depreciate(tx, w, id, `${Y}-01`);
      await closeYear(tx, w);
      ok(await confirm(w, id));
      const rows = await scheduleOf(tx, id);
      expect(rows.map((r) => r.month).slice(0, 2)).toEqual([`${Y}-01`, `${NEXT}-01`]);
      expect(total(rows)).toBe(40 * JT);
      expect((await assetOf(tx, id)).asOf).toBe(`${NEXT}-01-01`);
    }, [`${NEXT}-12-31`]);
  });

  it('a list with one wrong row changes nothing and names the row; without it every asset is confirmed', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 200 * JT, 100 * JT);
      const [a, b] = [await legacy(tx, w), await legacy(tx, w)];
      const row = (assetId: string, openingAccumulated: number) => ({ assetId, acquisitionSource: 'OPENING', openingAccumulated });
      const bad = await confirmList(w, [row(a, 60 * JT), row(b, 41 * JT)]);
      expect(bad).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      expect(bad.body.error).toMatch(/^Aset ke-2 \(FA-/);
      for (const id of [a, b]) {
        expect(await assetOf(tx, id)).toMatchObject({ source: 'LEGACY', accumulated: 0, bookValue: 100 * JT });
        expect(await scheduleOf(tx, id)).toHaveLength(60);
      }
      expect((await confirmList(w, [row(a, 60 * JT), row(a, 40 * JT)])).status).toBe(400);
      expect(ok(await confirmList(w, [row(a, 60 * JT), row(b, 40 * JT)])).body).toMatchObject({ count: 2, items: [{ id: a }, { id: b }] });
    });
  });

  it('an asset disposed of without a journal: refused by the route, accepted for step 11', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 100 * JT, 60 * JT);
      const id = await legacy(tx, w);
      await tx.fixedAsset.update({ where: { id }, data: { status: 'Disposed', disposalDate: new Date(`${Y}-02-10T00:00:00.000Z`), disposalAmount: 50 * JT } });
      expect(await confirm(w, id)).toMatchObject(refused(FIXED_ASSET_NOT_ACTIVE));
      await confirmLegacyAssetInTx(tx, id, { source: 'OPENING', openingAccumulated: 60 * JT }, w.userId, { allowDisposed: true });
      expect(await assetOf(tx, id)).toMatchObject({ status: 'Disposed', source: 'OPENING', bookValue: 40 * JT });
      const row = (await assetRegisterAsOf(tx, `${NEXT}-01-01`)).legacyDisposed.find((r) => r.assetId === id);
      expect([Number(row?.cost), Number(row?.accumulated)]).toEqual([100 * JT, 60 * JT]);
    }, []);
  });
});

d('confirming an old asset by its purchase journal', () => {
  it('links the journal and keeps the schedule; two assets of one list share its debit', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w);
      const [a, b] = [await bought(tx, w, { acquisitionCost: 60 * JT }), await bought(tx, w, { acquisitionCost: 60 * JT + 1 })];
      await depreciate(tx, w, a, `${Y}-04`);
      const row = (assetId: string) => ({ assetId, acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journal.id });
      expect(await confirmList(w, [row(a), row(b)])).toMatchObject(refused(ACQUISITION_EXCEEDS_JOURNAL));
      const before = await scheduleOf(tx, a);
      ok(await link(w, a, journal.id));
      expect(await scheduleOf(tx, a)).toEqual(before);
      expect(await assetOf(tx, a)).toMatchObject({ source: 'LINK_JOURNAL', journalId: journal.id, opening: 0, accumulated: JT, bookValue: 59 * JT });
      ok(await cancel(w, b));
      const c = await bought(tx, w, { acquisitionCost: 60 * JT });
      ok(await link(w, c, journal.id));
    });
  });

  it('months of a closed year are decided at once: charged already, or caught up', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w, 240 * JT);
      const [charged, late] = [await bought(tx, w), await bought(tx, w)];
      await chargedByHand(tx, w, `${Y}-12-31`, 18 * JT);
      await closeYear(tx, w);
      expect(await link(w, charged, journal.id)).toMatchObject(refused(CLOSED_MONTHS_UNDECIDED, 409));
      ok(await link(w, charged, journal.id, { closedMonths: 'IN_OPENING' }));
      expect(await assetOf(tx, charged)).toMatchObject({ opening: 18 * JT, accumulated: 18 * JT, asOf: `${NEXT}-01-01` });
      expect((await scheduleOf(tx, charged))[0]).toEqual({ month: `${NEXT}-01`, amount: 2 * JT, isPosted: false });

      expect(await link(w, late, journal.id, { closedMonths: 'IN_OPENING' })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      ok(await link(w, late, journal.id, { closedMonths: 'ARREARS' }));
      expect(await assetOf(tx, late)).toMatchObject({ opening: 0, accumulated: 18 * JT, bookValue: 102 * JT });
      expect((await scheduleOf(tx, late)).filter((r) => r.isPosted)).toHaveLength(9);
      expect(await glOf(tx, w.retained)).toBe(-18 * JT);
    }, [`${NEXT}-12-31`]);
  });

  it('bought on 28 January, paid on 3 February, 2447 posted and closed: linked, because nothing else is left', async () => {
    await inWorld(async (tx, w) => {
      const id = await bought(tx, w, { acquisitionDate: `${Y}-01-28` });
      const journal = await purchase(tx, w, 120 * JT, `${Y}-02-03`);
      const entryIds: string[] = [];
      for (let month = 2; month <= 12; month++) entryIds.push(await depreciate(tx, w, id, `${Y}-${String(month).padStart(2, '0')}`));
      // The year is open: un-post, cancel the registration and register it in February.
      expect(await link(w, id, journal.id)).toMatchObject(refused(ACQUISITION_JOURNAL_TOO_LATE));

      await closeYear(tx, w);
      expect(await confirm(w, id, { openingAccumulated: 0 })).toMatchObject(refused(OPENING_AFTER_CUTOVER));
      expect(await callRoute(fixedAssetsRouter, 'post', '/:id/depreciation/:entryId/cancel', { ...w.actor, params: { id, entryId: entryIds.at(-1)! }, body: {} }))
        .toMatchObject(refused(PERIOD_CLOSED));
      expect(await cancel(w, id)).toMatchObject(refused(FIXED_ASSET_HAS_DEPRECIATION));
      const before = await scheduleOf(tx, id);
      ok(await link(w, id, journal.id));
      expect(await scheduleOf(tx, id)).toEqual(before);
      expect(await assetOf(tx, id)).toMatchObject({ source: 'LINK_JOURNAL', journalId: journal.id, opening: 0, accumulated: 22 * JT, bookValue: 98 * JT });
    }, [...YEAR_ENDS, `${NEXT}-03-15`]);
  });

  it('charged already, every month closed: the cents an old schedule was rounded up by are not claimed', async () => {
    await inWorld(async (tx, w) => {
      const id = await bought(tx, w, { acquisitionDate: `${Y}-01-10`, acquisitionCost: 10 * JT, usefulLifeMonths: 11 });
      await tx.depreciationEntry.updateMany({ where: { fixedAssetId: id }, data: { amount: 909_090.91 } });
      const journal = await purchase(tx, w, 10 * JT, `${Y}-01-10`);
      await chargedByHand(tx, w, `${Y}-12-31`, 10 * JT);
      await closeYear(tx, w);
      ok(await link(w, id, journal.id, { closedMonths: 'IN_OPENING' }));
      expect(await assetOf(tx, id)).toMatchObject({ opening: 10 * JT, accumulated: 10 * JT, bookValue: 0 });
      expect(await scheduleOf(tx, id)).toEqual([]);
    }, [`${NEXT}-12-31`]);
  });

  it('one list with openings on different days: a balance counts once, also on the day another asset did not check', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w, 246 * JT);
      const [a, b, c] = [await bought(tx, w), await bought(tx, w, { acquisitionCost: 6 * JT, usefulLifeMonths: 3 }), await bought(tx, w)];
      // 18, 6 (by July) and 18 are needed; 1 of the 42 arises after 1 January 2448.
      await chargedByHand(tx, w, `${Y}-06-30`, 6 * JT);
      await chargedByHand(tx, w, `${Y}-12-31`, 35 * JT);
      await chargedByHand(tx, w, `${NEXT}-02-01`, JT);
      await closeYear(tx, w);
      const rows = [a, b, c].map((assetId) => ({ assetId, acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journal.id, closedMonths: 'IN_OPENING' }));
      const short = await confirmList(w, rows);
      expect(short).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      expect(short.body.error).toMatch(new RegExp(`^Aset ke-3 .*Pada ${NEXT}-01-01`));

      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });
      await chargedByHand(tx, w, `${Y}-12-31`, JT);
      await chargedByHand(tx, w, `${NEXT}-02-01`, -JT);
      await closeYear(tx, w);
      expect(ok(await confirmList(w, rows)).body.items.map((i: { openingAsOf: string }) => i.openingAsOf)).toEqual([`${NEXT}-01-01`, `${Y}-07-01`, `${NEXT}-01-01`]);
    }, [`${NEXT}-12-31`]);
  });

  it('a list that catches up too many months is refused before anything is posted', async () => {
    await inWorld(async (tx, w) => {
      const count = Math.floor(MAX_LIST_ARREARS / 11) + 1;
      const journal = await purchase(tx, w, count * 11 * JT, `${Y}-01-10`);
      const assetIds: string[] = [];
      while (assetIds.length < count) assetIds.push(await bought(tx, w, { acquisitionDate: `${Y}-01-10`, acquisitionCost: 11 * JT, usefulLifeMonths: 11 }));
      await closeYear(tx, w);
      const rows = assetIds.map((assetId) => ({ assetId, acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journal.id, closedMonths: 'ARREARS' }));
      expect(await confirmList(w, rows)).toMatchObject(refused(CONFIRM_LIST_TOO_LARGE));
      expect(await tx.fixedAsset.count({ where: { id: { in: assetIds }, acquisitionSource: 'LEGACY' } })).toBe(count);
      expect(await glOf(tx, w.registers.accumulated.id)).toBe(0);
    }, []);
  });
});

d('cancelling a registration', () => {
  const register = (w: World, over: Record<string, unknown> = {}) => callRoute(fixedAssetsRouter, 'post', '/', { ...w.actor, body: {
    name: 'IT-A4C Salah ketik', category: 'IT-A4C', acquisitionDate: `${NEXT}-02-10`, acquisitionCost: 120 * JT, usefulLifeMonths: 60, ...accountsOf(w),
    acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id, ...over,
  } });

  it('voids the journal, removes the schedule and frees the EAM asset for a new registration', async () => {
    await inWorld(async (tx, w) => {
      const tag = Math.random().toString(36).slice(2, 8);
      const category = await tx.gaAssetCategory.create({ data: { code: `A4C-${tag}`, name: `IT-A4C ${tag}` } });
      const branch = await tx.gaBranch.create({ data: { code: `A4C-${tag}`, name: `IT-A4C ${tag}` } });
      const ga = await tx.gaAsset.create({ data: { code: `IT-A4C-${tag}`, name: 'Mesin uji', categoryId: category.id, branchId: branch.id } });
      const wrong = ok(await register(w, { gaAssetId: ga.id }), 201).body;
      expect(await cancel(w, wrong.id, w.clerk)).toMatchObject({ status: 403 });
      expect((await register(w, { gaAssetId: ga.id })).status).toBe(409);

      expect(ok(await cancel(w, wrong.id)).body).toMatchObject({ id: wrong.id, voidedJournal: wrong.acquisitionJournalEntry.entryNumber });
      expect(await assetOf(tx, wrong.id)).toMatchObject({ status: 'Cancelled', journalId: null, gaAssetId: null });
      expect(await scheduleOf(tx, wrong.id)).toEqual([]);
      expect(await tx.journalEntry.findUniqueOrThrow({ where: { id: wrong.acquisitionJournalEntryId } }))
        .toMatchObject({ status: 'Cancelled', cancelledById: w.actor.userId, cancelReason: 'salah harga' });
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(0);
      const audit = await tx.auditLog.findFirstOrThrow({ where: { entityId: wrong.id, action: CANCEL_ASSET_REGISTRATION_ACTION } });
      expect(audit.oldValues).toMatchObject({ gaAssetId: ga.id, acquisitionJournalEntryId: wrong.acquisitionJournalEntryId });

      expect(await cancel(w, wrong.id)).toMatchObject(refused(STALE_STATUS));
      const edit = await callRoute(fixedAssetsRouter, 'put', '/:id', { ...w.actor, params: { id: wrong.id }, body: { gaAssetId: ga.id } });
      expect(edit).toMatchObject(refused(FIXED_ASSET_NOT_ACTIVE));
      expect(ok(await register(w, { gaAssetId: ga.id, acquisitionCost: 100 * JT }), 201).body.gaAsset.id).toBe(ga.id);
    });
  });

  it('refused once a month is posted, until it is un-posted, and in a closed year; a linked journal stays', async () => {
    await inWorld(async (tx, w) => {
      const { body: asset } = ok(await register(w), 201);
      const entryId = await depreciate(tx, w, asset.id, `${NEXT}-03`);
      expect(await cancel(w, asset.id)).toMatchObject(refused(FIXED_ASSET_HAS_DEPRECIATION));
      ok(await callRoute(fixedAssetsRouter, 'post', '/:id/depreciation/:entryId/cancel', { ...w.actor, params: { id: asset.id, entryId }, body: {} }));
      ok(await cancel(w, asset.id));

      const journal = await purchase(tx, w);
      const source = { acquisitionDate: `${Y}-03-10`, acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journal.id, counterAccountId: undefined };
      const linked = ok(await register(w, source), 201).body;
      expect(ok(await cancel(w, linked.id)).body.voidedJournal).toBeNull();
      expect((await tx.journalEntry.findUniqueOrThrow({ where: { id: journal.id } })).status).toBe('Submitted');
      ok(await register(w, source), 201);

      const old = ok(await register(w, { acquisitionDate: `${Y}-12-10` }), 201).body;
      await closeYear(tx, w);
      expect(await cancel(w, old.id)).toMatchObject(refused(PERIOD_CLOSED));
      expect((await assetOf(tx, old.id)).status).toBe('Active');
    });
  });

  it('a bulk run that collected the rows before the registration was cancelled still posts the other assets', async () => {
    await inWorld(async (tx, w) => {
      await openingBalance(tx, w, 100 * JT, 0);
      const [stays, goes] = [await legacy(tx, w), await legacy(tx, w)];
      const due = await tx.depreciationEntry.findMany({ where: { fixedAssetId: { in: [stays, goes] }, periodDate: new Date(`${Y}-01-01T00:00:00.000Z`) } });
      expect(due).toHaveLength(2);
      ok(await cancel(w, goes));
      const run = (entryIds: string[]) => postDepreciationEntriesInTx(tx, { entryIds, actorId: w.userId, now: new Date() });
      const { posted, skipped } = await run(due.map((e) => e.id));
      expect([posted.map((p) => p.assetId), skipped]).toEqual([[stays], []]);
      expect(await run(due.filter((e) => e.fixedAssetId === goes).map((e) => e.id))).toEqual({ posted: [], skipped: [] });
    });
  });

  it('an old asset with a salvage value above its cost, on an unmapped account: confirmation refused, cancel works and frees the account', async () => {
    await inWorld(async (tx, w) => {
      const id = await legacy(tx, w);
      const wrongAccount = await leaf(tx, 'KAS-SALAH', 'ASSET', 'CURRENT_ASSET', 'OPERATING');
      await tx.$executeRaw`ALTER TABLE fixed_assets DROP CONSTRAINT fixed_assets_salvage_within_cost_check`;
      await tx.fixedAsset.update({ where: { id }, data: { salvageValue: 101 * JT, assetAccountId: wrongAccount.id } });
      await tx.$executeRaw`ALTER TABLE fixed_assets ADD CONSTRAINT fixed_assets_salvage_within_cost_check CHECK (salvage_value <= acquisition_cost) NOT VALID`;
      expect((await loadControlAccountMap(tx, ['FIXED_ASSET'])).has(wrongAccount.id)).toBe(true);
      expect(await confirm(w, id)).toMatchObject(refused('SALVAGE_EXCEEDS_COST'));
      ok(await cancel(w, id));
      expect((await loadControlAccountMap(tx, ['FIXED_ASSET'])).has(wrongAccount.id)).toBe(false);
    });
  });
});

d('readers', () => {
  it('list filters, category summary and dashboard leave cancelled registrations and the months of a disposed asset out', async () => {
    await inWorld(async (tx, w) => {
      const read = async () => (await callRoute(dashboardRouter, 'get', '/', w.actor)).body;
      const before = (await read()).summary;
      const [active, disposed, cancelled] = [await legacy(tx, w), await legacy(tx, w), await legacy(tx, w)];
      await openingBalance(tx, w, 200 * JT, 0);
      await depreciate(tx, w, disposed, `${Y}-01`);
      await tx.fixedAsset.update({ where: { id: disposed }, data: { status: 'Disposed', disposalDate: new Date(`${NEXT}-01-10T00:00:00.000Z`) } });
      ok(await cancel(w, cancelled));

      const after = await read();
      expect(after.summary.count - before.count).toBe(1);
      expect(after.summary.depreciationThisMonthEntries - before.depreciationThisMonthEntries).toBe(1);
      const disposedNumber = (await tx.fixedAsset.findUniqueOrThrow({ where: { id: disposed } })).assetNumber;
      expect(after.depreciationDue.upcoming.map((e: { assetNumber: string }) => e.assetNumber)).not.toContain(disposedNumber);

      const list = async (query: Record<string, string>) =>
        (await callRoute(fixedAssetsRouter, 'get', '/', { ...w.actor, query: { page: '1', category: 'IT-A4C', ...query } })).body.data.map((a: { id: string }) => a.id);
      expect(await list({ status: 'Cancelled' })).toEqual([cancelled]);
      expect(await list({ status: 'Active', acquisitionSource: 'LEGACY' })).toEqual([active]);
      const summary = (await callRoute(fixedAssetsRouter, 'get', '/summary/by-category', w.actor)).body;
      expect(summary.find((s: { category: string }) => s.category === 'IT-A4C')).toMatchObject({ count: 1, total_cost: 100 * JT });
    }, []);
  });
});
