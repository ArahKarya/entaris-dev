/**
 * E8-R4 OPENING (PR-10.A4b, plan step 10 §2.4, questions #4, #5, #18), fixture years 2445-2446.
 * - An asset owned before the cut-over: its journal (cost, accumulated, opening equity) on the cut-over
 *   day and a schedule from the cut-over month; fully depreciated; acquired after the cut-over.
 * - alreadyInGl: nothing posted, limited to the unregistered balance of both accounts, now and on the
 *   opening day; a linked journal cannot take that balance again; a journal over an unregistered balance
 *   asks first (OPENING_MAY_DUPLICATE); a closed cut-over year takes only alreadyInGl.
 * - A link to a journal of a closed year decides the closed months at once: IN_OPENING or ARREARS. Months
 *   before the cut-over in an open year are caught up against its expense, and refuse a NEW_JOURNAL.
 * - closedMonths and the opening figures are refused where nothing uses them.
 * - Method none (land): no schedule, no depreciation accounts; the CHECK refuses that for other methods.
 * - A manual journal on a fixed asset account needs journal.control.
 * - Committed race: two alreadyInGl registrations over one balance.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';

const state = vi.hoisted(() => ({ tx: null as Tx | null, client: null as PrismaClient | null }));
/** The rollback transaction while one is open, else the real client (the race needs separate connections). */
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
import { systemAccounts } from '../../services/systemAccounts';
import { invalidatePermissionCache } from '../../services/permissionService';
import { ACCOUNT_CONTROL } from '../../services/ledger/accountGuard';
import { accountBalancesAsOf } from '../../services/ledger/ledgerQueries';
import { describeAccountOpening, setOpeningBalanceInTx } from '../../services/ledger/openingBalance';
import { OPENING_ACCUMULATED_TOO_HIGH, OPENING_REMAINING_MONTHS_REQUIRED } from '../../services/assets/fixedAssetCreate';
import {
  ACQUISITION_BEFORE_CUTOVER, CLOSED_MONTHS_NOT_APPLICABLE, CLOSED_MONTHS_UNDECIDED, OPENING_AFTER_CUTOVER, OPENING_EXCEEDS_LEDGER, OPENING_MAY_DUPLICATE,
  OPENING_YEAR_CLOSED,
} from '../../services/assets/fixedAssetOpening';
import { PERIOD_LOCKED } from '../../utils/periodGuard';
import { createCapUser } from '../helpers/rbacFixture';
import { createFiscalYear } from '../helpers/periodFixture';
import { assertReportsAgree, createReportWorld, leaf, postReportJournal, setCutoverDay } from '../helpers/reportFixture';
import {
  assertRegistersMatchGl, createAssetAccounts, createRegisterWorld, mapRegisterRole, registerDifferences, type RegisterSnapshot,
  type RegisterWorld, depreciateFromNextMonth,
} from '../helpers/registerFixture';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;
const Y = 2445;
const NEXT = Y + 1;
const JT = 1_000_000;
const CUTOVER = `${Y}-01-01`;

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
  next: { id: string };
  equity: string;
  retained: string;
  actor: { userId: string; role: string };
}

/**
 * Runs `fn` on 15 March 2446 in a rolled back world with a stored cut-over. Afterwards the reports agree and
 * the asset register equals the GL on `matchOn`, compared with what the database held before.
 */
async function inWorld(
  fn: (tx: Tx, w: World) => Promise<void>,
  matchOn: readonly string[] = [CUTOVER, `${Y}-12-31`, `${NEXT}-12-31`],
  cutover = CUTOVER,
) {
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
        const equity = (await leaf(tx, 'EKUITAS-AWAL', 'EQUITY', 'EQUITY', 'FINANCING')).id;
        const retained = (await leaf(tx, 'LABA-DITAHAN', 'EQUITY', 'EQUITY', 'FINANCING')).id;
        await mapRegisterRole(tx, 'OPENING_EQUITY', equity);
        await mapRegisterRole(tx, 'RETAINED_EARNINGS', retained);
        await setCutoverDay(tx, cutover);
        const w: World = {
          ...base, equity, retained, next: await createFiscalYear(tx, { year: NEXT }),
          actor: await createCapUser(tx, ['doc.cancel', 'journal.control'], { perms: { fixed_assets: 'edit', journal: 'edit' } }),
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

const register = (w: World, over: Record<string, unknown>, actor = w.actor): Promise<RouteResult> => callRoute(fixedAssetsRouter, 'post', '/', {
  ...actor,
  body: {
    name: 'IT-A4B Mesin', category: 'IT-A4B', acquisitionDate: `${Y - 2}-01-10`, acquisitionCost: 100 * JT, usefulLifeMonths: 60,
    assetAccountId: w.registers.fixedAsset.id, depreciationAccountId: w.registers.depreciationExpense.id,
    accumulatedDepAccountId: w.registers.accumulated.id,
    ...over,
  },
});
const opening = (w: World, over: Record<string, unknown> = {}) =>
  register(w, { acquisitionSource: 'OPENING', openingAccumulated: 40 * JT, remainingMonths: 36, ...over });
const inGl = (w: World, over: Record<string, unknown> = {}) => opening(w, { alreadyInGl: true, ...over });
const depreciate = (w: World, id: string, entryId: string) =>
  callRoute(fixedAssetsRouter, 'post', '/:id/depreciate', { ...w.actor, params: { id }, body: { entryId } });

/** Opening figures someone imported: DR the asset account / CR accumulated depreciation and capital. */
const imported = (tx: Tx, w: World, cost: number, accumulated: number) => postReportJournal(tx, w, {
  at: CUTOVER,
  lines: [
    { accountId: w.registers.fixedAsset.id, debit: cost },
    { accountId: w.registers.accumulated.id, credit: accumulated },
    { accountId: w.accounts.capital.id, credit: cost - accumulated },
  ],
});
/** A machine bought by hand, by default 120 jt on 10 March 2445: 2 jt a month from April. */
const purchase = async (tx: Tx, w: World, at = `${Y}-03-10`, cost = 120 * JT) => (await postReportJournal(tx, w, {
  at, sourceType: 'MANUAL',
  lines: [{ accountId: w.registers.fixedAsset.id, debit: cost }, { accountId: w.accounts.cash.id, credit: cost }],
})).journal;
/** Depreciation charged by hand. */
const chargedByHand = (tx: Tx, w: World, at: string, amount: number) => postReportJournal(tx, w, { at, lines: [
  { accountId: w.registers.depreciationExpense.id, debit: amount }, { accountId: w.registers.accumulated.id, credit: amount },
] });
const newJournal = (w: World, over: Record<string, unknown> = {}) => register(w, {
  acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id, acquisitionDate: `${Y}-03-10`, acquisitionCost: 120 * JT, ...over,
});
const late = (w: World, journalId: string, over: Record<string, unknown> = {}, actor = w.actor) => register(w, {
  acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journalId, acquisitionDate: `${Y}-03-10`, acquisitionCost: 120 * JT, ...over,
}, actor);
const closeYear = (tx: Tx, w: World) => tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true } });

const scheduleOf = async (tx: Tx, id: string) =>
  (await tx.depreciationEntry.findMany({ where: { fixedAssetId: id }, orderBy: { seq: 'asc' } }))
    .map((e) => ({ id: e.id, month: e.periodDate.toISOString().slice(0, 7), amount: Number(e.amount), isPosted: e.isPosted, journalEntryId: e.journalEntryId }));
const total = (rows: ReadonlyArray<{ amount: number }>) => rows.reduce((sum, r) => sum + Math.round(r.amount * 100), 0) / 100;
const glOf = async (tx: Tx, accountId: string, asOf = `${NEXT}-12-31`) =>
  Number((await accountBalancesAsOf(tx, asOf, { accountIds: [accountId] })).get(accountId)?.balance ?? 0);
const assetsOf = (tx: Tx) => tx.fixedAsset.count({ where: { category: 'IT-A4B' } });

const refused = (code: string, status = 400) => ({ status, body: { code } });
function expectCreated(r: RouteResult): RouteResult {
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r;
}

d('OPENING with its journal', () => {
  it('100 jt, 40 jt accumulated, 36 months left: first entry January, 12 in the first year, 36 in all', async () => {
    await inWorld(async (tx, w) => {
      const { body } = expectCreated(await opening(w, { salvageValue: 6 * JT }));
      expect(body).toMatchObject({ acquisitionSource: 'OPENING', fiscalYearId: w.fy.id, status: 'Active' });
      expect([body.accumulatedDepreciation, body.openingAccumulated, body.bookValue].map(Number)).toEqual([40 * JT, 40 * JT, 60 * JT]);
      expect(new Date(body.openingAsOf).toISOString().slice(0, 10)).toBe(CUTOVER);

      const rows = await scheduleOf(tx, body.id);
      expect(rows).toHaveLength(36);
      expect(rows[0].month).toBe(`${Y}-01`);
      expect(rows.filter((r) => r.month.startsWith(`${Y}-`))).toHaveLength(12);
      expect(total(rows)).toBe(54 * JT);

      const journal = await tx.journalEntry.findUniqueOrThrow({ where: { id: body.acquisitionJournalEntryId }, include: { items: true } });
      expect(journal).toMatchObject({ sourceType: 'OPENING', sourceKey: `ASSET_ACQUISITION:${body.id}`, fiscalYearId: w.fy.id });
      expect(journal.date.toISOString().slice(0, 10)).toBe(CUTOVER);
      expect(journal.items.map((i) => [i.accountId, Number(i.debit), Number(i.credit)]).sort()).toEqual([
        [w.registers.fixedAsset.id, 100 * JT, 0], [w.registers.accumulated.id, 0, 40 * JT], [w.equity, 0, 60 * JT],
      ].sort());

      expect((await depreciate(w, body.id, rows[0].id)).status).toBe(200);
      expect(await glOf(tx, w.registers.accumulated.id)).toBe(-40 * JT - rows[0].amount);

      // The account's own opening balance counts the journal: entering the same 100 jt posts nothing more.
      const same = await setOpeningBalanceInTx(tx, { target: { kind: 'ACCOUNT', accountId: w.registers.fixedAsset.id }, amount: '100000000', userId: w.userId });
      expect(same.action).toBe('unchanged');
    });
  });

  it('fully depreciated: no schedule, the book value is the salvage value', async () => {
    await inWorld(async (tx, w) => {
      const { body } = expectCreated(await opening(w, { salvageValue: 5 * JT, openingAccumulated: 95 * JT, remainingMonths: undefined }));
      expect(await scheduleOf(tx, body.id)).toEqual([]);
      expect(Number(body.bookValue)).toBe(5 * JT);
      // Nothing left at all: the journal has no equity line.
      const scrap = expectCreated(await opening(w, { openingAccumulated: 100 * JT, remainingMonths: 0 }));
      expect(await tx.journalItem.count({ where: { journalEntryId: scrap.body.acquisitionJournalEntryId } })).toBe(2);
    });
  });

  it('fully depreciated without a salvage value: the opening balance of both accounts counts its journal', async () => {
    await inWorld(async (tx, w) => {
      const { body } = expectCreated(await opening(w, { openingAccumulated: 100 * JT, remainingMonths: 0 }));
      const { entryNumber } = await tx.journalEntry.findUniqueOrThrow({ where: { id: body.acquisitionJournalEntryId } });
      for (const [accountId, amount] of [[w.registers.fixedAsset.id, '100000000.00'], [w.registers.accumulated.id, '-100000000.00']]) {
        expect(await describeAccountOpening(tx, accountId)).toMatchObject({ amount, journals: [], sameDayOpeningEquity: [entryNumber] });
        const same = await setOpeningBalanceInTx(tx, { target: { kind: 'ACCOUNT', accountId }, amount, userId: w.userId });
        expect(same.action).toBe('unchanged');
      }
    });
  });

  it('refuses an asset acquired from the cut-over on, bad figures and a locked cut-over month; nothing is stored', async () => {
    await inWorld(async (tx, w) => {
      expect(await opening(w, { acquisitionDate: CUTOVER })).toMatchObject(refused(OPENING_AFTER_CUTOVER));
      expect(await opening(w, { acquisitionDate: `${Y}-02-01`, alreadyInGl: true })).toMatchObject(refused(OPENING_AFTER_CUTOVER));
      expect(await opening(w, { salvageValue: 61 * JT })).toMatchObject(refused(OPENING_ACCUMULATED_TOO_HIGH));
      expect(await opening(w, { remainingMonths: 0 })).toMatchObject(refused(OPENING_REMAINING_MONTHS_REQUIRED));
      expect((await opening(w, { openingAccumulated: undefined })).status).toBe(400);
      expect((await opening(w, { depreciationAccountId: null })).status).toBe(400);
      const lockDate = new Date(`${Y}-01-31T00:00:00.000Z`);
      await tx.periodLock.upsert({ where: { id: 1 }, create: { id: 1, lockDate }, update: { lockDate } });
      expect(await opening(w)).toMatchObject(refused(PERIOD_LOCKED));
      expect(await assetsOf(tx)).toBe(0);
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(0);
    });
  });
});

d('OPENING already in the ledger', () => {
  it('takes no more than the unregistered balance, 1 rupiah short is refused on either account; posts nothing', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 100 * JT, 40 * JT);
      const journals = () => tx.journalEntry.count({ where: { fiscalYearId: w.fy.id } });
      const held = await journals();
      expect(await inGl(w, { acquisitionCost: 100 * JT + 1 })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      expect(await inGl(w, { openingAccumulated: 40 * JT + 1 })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      const { body } = expectCreated(await inGl(w));
      expect(body).toMatchObject({ acquisitionSource: 'OPENING', acquisitionJournalEntryId: null });
      expect((await scheduleOf(tx, body.id))[0].month).toBe(`${Y}-01`);
      expect(await inGl(w, { acquisitionCost: 1, openingAccumulated: 0 })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      expect(await journals()).toBe(held);
    });
  });

  it('a balance that arose after the opening day is not the opening of an older asset', async () => {
    await inWorld(async (tx, w) => {
      const may = await purchase(tx, w, `${Y}-05-10`, 100 * JT);
      const older = { openingAccumulated: 0, remainingMonths: 36 };
      const later = await inGl(w, older);
      expect(later).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      expect(later.body.error).toContain(`Pada ${CUTOVER}, saldo akun aset`);
      await purchase(tx, w, CUTOVER, 100 * JT);
      await chargedByHand(tx, w, `${Y}-06-30`, 40 * JT);
      expect((await inGl(w)).body.error).toContain(`Pada ${CUTOVER}, saldo akumulasi`);
      await postReportJournal(tx, w, { at: `${Y}-06-30`, lines: [
        { accountId: w.registers.accumulated.id, debit: 40 * JT }, { accountId: w.registers.depreciationExpense.id, credit: 40 * JT },
      ] });
      expectCreated(await inGl(w, older));
      // The machine of May keeps its own journal.
      expectCreated(await late(w, may.id, { acquisitionDate: `${Y}-05-10`, acquisitionCost: 100 * JT }));
    });
  });

  it('a journal whose debit an alreadyInGl asset took cannot be linked, also not on the balance of a later purchase', async () => {
    await inWorld(async (tx, w) => {
      const first = await purchase(tx, w, CUTOVER, 100 * JT);
      expectCreated(await inGl(w, { openingAccumulated: 0 }));
      const again = () => late(w, first.id, { acquisitionDate: CUTOVER, acquisitionCost: 100 * JT });
      expect(await again()).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));

      const may = await purchase(tx, w, `${Y}-05-10`, 100 * JT);
      expect(await again()).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      // An asset nobody confirmed yet does not hold back the rightful link.
      const { id, createdAt: _at, updatedAt: _up, ...row } = await tx.fixedAsset.findFirstOrThrow({ where: { category: 'IT-A4B' } });
      const legacy = await tx.fixedAsset.create({ data: { ...row, assetNumber: `IT-A4B-${id.slice(0, 8)}`, acquisitionSource: 'LEGACY', openingAsOf: null } });
      expectCreated(await late(w, may.id, { acquisitionDate: `${Y}-05-10`, acquisitionCost: 100 * JT }));
      await tx.fixedAsset.update({ where: { id: legacy.id }, data: { status: 'Cancelled' } });
    });
  });

  it('a journal over an unregistered balance as large as the cost waits for a confirmation', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 100 * JT, 40 * JT);
      expect(await opening(w)).toMatchObject(refused(OPENING_MAY_DUPLICATE, 409));
      expect(await assetsOf(tx)).toBe(0);
      // Larger than what is there, or confirmed: posted. The imported balance stays free for its own asset.
      expectCreated(await opening(w, { acquisitionCost: 100 * JT + 1 }));
      expectCreated(await opening(w, { confirmNotInGl: true }));
      expectCreated(await inGl(w));
      expect(await glOf(tx, w.registers.fixedAsset.id)).toBe(300 * JT + 1);
    });
  });

  it('a closed cut-over year: only alreadyInGl, and the schedule starts in the open year', async () => {
    await inWorld(async (tx, w) => {
      await imported(tx, w, 100 * JT, 52 * JT);
      await closeYear(tx, w);
      expect(await opening(w)).toMatchObject(refused(OPENING_YEAR_CLOSED));
      const { body } = expectCreated(await inGl(w, { openingAccumulated: 52 * JT, remainingMonths: 24 }));
      expect(body.fiscalYearId).toBe(w.next.id);
      expect(new Date(body.openingAsOf).toISOString().slice(0, 10)).toBe(`${NEXT}-01-01`);
      const rows = await scheduleOf(tx, body.id);
      expect([rows.length, rows[0].month, total(rows)]).toEqual([24, `${NEXT}-01`, 48 * JT]);
    }, [`${NEXT}-01-01`, `${NEXT}-12-31`]);
  });
});

d('LINK_JOURNAL to a closed year', () => {
  it('asks what happened to the closed months; IN_OPENING takes what the ledger was charged', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w);
      await closeYear(tx, w);
      const undecided = await late(w, journal.id);
      expect(undecided).toMatchObject(refused(CLOSED_MONTHS_UNDECIDED, 409));
      expect(undecided.body.error).toContain(`9 bulan penyusutan aset ini (${Y}-04 s.d. ${Y}-12, Rp 18.000.000)`);
      expect(await late(w, journal.id, { closedMonths: 'IN_OPENING' })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));

      // Charged by hand at year end, 17 jt instead of 18.
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: false } });
      await chargedByHand(tx, w, `${Y}-12-31`, 17 * JT);
      await closeYear(tx, w);
      expect(await late(w, journal.id, { closedMonths: 'IN_OPENING' })).toMatchObject(refused(OPENING_EXCEEDS_LEDGER));
      const { body } = expectCreated(await late(w, journal.id, { closedMonths: 'IN_OPENING', openingAccumulated: 17 * JT }));
      expect(body).toMatchObject({ acquisitionSource: 'LINK_JOURNAL', acquisitionJournalEntryId: journal.id, fiscalYearId: w.fy.id });
      expect([body.openingAccumulated, body.bookValue].map(Number)).toEqual([17 * JT, 103 * JT]);
      const rows = await scheduleOf(tx, body.id);
      expect([rows.length, rows[0].month, total(rows)]).toEqual([51, `${NEXT}-01`, 103 * JT]);
      expect((await depreciate(w, body.id, rows[0].id)).status).toBe(200);
    }, [`${NEXT}-01-01`, `${NEXT}-12-31`]);
  });

  it('ARREARS posts every closed month at once against retained earnings, with journal.control', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w);
      await closeYear(tx, w);
      const clerk = await createCapUser(tx, [], { perms: { fixed_assets: 'edit' } });
      expect((await late(w, journal.id, { closedMonths: 'ARREARS' }, clerk)).status).toBe(403);

      const { body } = expectCreated(await late(w, journal.id, { closedMonths: 'ARREARS' }));
      const rows = await scheduleOf(tx, body.id);
      const closed = rows.filter((r) => r.month < `${NEXT}-01`);
      expect([rows.length, closed.length, closed.every((r) => r.isPosted), rows[9].isPosted]).toEqual([60, 9, true, false]);
      const journals = await tx.journalEntry.findMany({ where: { id: { in: closed.map((r) => r.journalEntryId!) } } });
      expect(new Set(journals.map((j) => j.entryNumber)).size).toBe(9);
      expect(new Set(journals.map((j) => j.date.toISOString().slice(0, 10)))).toEqual(new Set([`${NEXT}-01-01`]));
      expect([Number(body.accumulatedDepreciation), Number(body.bookValue)]).toEqual([18 * JT, 102 * JT]);
      expect(await glOf(tx, w.retained)).toBe(-18 * JT);
      expect(await glOf(tx, w.registers.accumulated.id)).toBe(-18 * JT);
      expect(await glOf(tx, w.registers.depreciationExpense.id)).toBe(0);
    });
  });
});

d('months before the stored cut-over in an open year', () => {
  const OPEN_BEFORE = [`${Y}-03-31`, `${Y}-08-31`, `${Y}-12-31`, `${NEXT}-12-31`];

  it('ARREARS charges them to the expense of their own month, and is refused while that year is locked', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w);
      expect(await late(w, journal.id)).toMatchObject(refused(CLOSED_MONTHS_UNDECIDED, 409));
      const lockAt = (day: string) => {
        const lockDate = new Date(`${day}T00:00:00.000Z`);
        return tx.periodLock.upsert({ where: { id: 1 }, create: { id: 1, lockDate }, update: { lockDate } });
      };
      await lockAt(`${Y}-12-31`);
      expect(await late(w, journal.id, { closedMonths: 'ARREARS' })).toMatchObject(refused(PERIOD_LOCKED));
      expect(await assetsOf(tx)).toBe(0);
      await lockAt(`${Y}-01-31`);

      const { body } = expectCreated(await late(w, journal.id, { closedMonths: 'ARREARS' }));
      const posted = (await scheduleOf(tx, body.id)).filter((r) => r.isPosted);
      const journals = await tx.journalEntry.findMany({ where: { id: { in: posted.map((r) => r.journalEntryId!) } }, orderBy: { date: 'asc' } });
      expect(journals.map((j) => j.date.toISOString().slice(0, 10))).toEqual(posted.map((r) => `${r.month}-01`));
      expect([posted.length, posted[0].month, posted[8].month]).toEqual([9, `${Y}-04`, `${Y}-12`]);
      expect(await glOf(tx, w.registers.depreciationExpense.id, `${Y}-12-31`)).toBe(18 * JT);
      expect(await glOf(tx, w.retained)).toBe(0);
    }, OPEN_BEFORE, `${NEXT}-01-01`);
  });

  it('a closed year goes to retained earnings and the open months after it to the expense', async () => {
    await inWorld(async (tx, w) => {
      const journal = await purchase(tx, w);
      await closeYear(tx, w);
      const { body } = expectCreated(await late(w, journal.id, { closedMonths: 'ARREARS' }));
      const rows = await scheduleOf(tx, body.id);
      expect([rows.filter((r) => r.isPosted).length, rows[11].month, rows[11].isPosted]).toEqual([11, `${NEXT}-03`, false]);
      expect(await glOf(tx, w.retained)).toBe(-18 * JT);
      expect(await glOf(tx, w.registers.depreciationExpense.id)).toBe(4 * JT);
      expect(await glOf(tx, w.registers.accumulated.id)).toBe(-22 * JT);
    }, OPEN_BEFORE.slice(-1), `${NEXT}-03-01`);
  });

  it('a new acquisition journal is refused for them; bought in the last month before the cut-over it is not', async () => {
    await inWorld(async (tx, w) => {
      const early = await newJournal(w);
      expect(early).toMatchObject(refused(ACQUISITION_BEFORE_CUTOVER));
      expect(early.body.error).toContain(`9 bulan penyusutan aset ini (${Y}-04 s.d. ${Y}-12, Rp 18.000.000)`);
      expect(await assetsOf(tx)).toBe(0);
      const { body } = expectCreated(await newJournal(w, { acquisitionDate: `${Y}-12-10` }));
      expect((await scheduleOf(tx, body.id))[0].month).toBe(`${NEXT}-01`);
    }, OPEN_BEFORE, `${NEXT}-01-01`);
  });
});

d('statements about past depreciation that nothing would use', () => {
  it('are refused instead of dropped, and nothing is stored', async () => {
    await inWorld(async (tx, w) => {
      const unused = refused(CLOSED_MONTHS_NOT_APPLICABLE);
      const journal = await purchase(tx, w);
      // Every month is still open: charging April to June by hand is no reason to skip them.
      for (const over of [
        { closedMonths: 'IN_OPENING', openingAccumulated: 6 * JT, remainingMonths: 57 }, { closedMonths: 'ARREARS' },
        { openingAccumulated: 6 * JT }, { remainingMonths: 57 },
      ]) expect(await late(w, journal.id, over), JSON.stringify(over)).toMatchObject(unused);
      for (const over of [{ closedMonths: 'ARREARS' }, { openingAccumulated: 6 * JT }, { remainingMonths: 57 }]) {
        expect(await newJournal(w, over), JSON.stringify(over)).toMatchObject(unused);
      }
      expect(await opening(w, { closedMonths: 'ARREARS' })).toMatchObject(unused);

      await closeYear(tx, w);
      expect(await late(w, journal.id, { closedMonths: 'ARREARS', openingAccumulated: 6 * JT })).toMatchObject(unused);
      expect(await late(w, journal.id, { closedMonths: 'ARREARS', remainingMonths: 57 })).toMatchObject(unused);
      expect(await assetsOf(tx)).toBe(0);
      expectCreated(await late(w, journal.id, { closedMonths: 'ARREARS' }));
    });
  });
});

d('assets without depreciation and the asset account', () => {
  it('land (none): no schedule and no depreciation accounts, for every source; the CHECK keeps other methods complete', async () => {
    await inWorld(async (tx, w) => {
      const land = { depreciationMethod: 'none', usefulLifeMonths: undefined, depreciationAccountId: undefined, accumulatedDepAccountId: undefined };
      const owned = expectCreated(await opening(w, { ...land, openingAccumulated: undefined, remainingMonths: undefined }));
      expect(owned.body).toMatchObject({ depreciationMethod: 'none', usefulLifeMonths: 0, depreciationAccount: null, accumulatedDepAccount: null });
      const buy = { ...land, acquisitionDate: `${Y}-03-10`, acquisitionCost: 120 * JT };
      const bought = expectCreated(await register(w, { ...buy, acquisitionSource: 'NEW_JOURNAL', counterAccountId: w.accounts.cash.id }));
      const journal = await purchase(tx, w);
      await closeYear(tx, w);
      // Nothing is depreciated, so a closed year leaves nothing to decide.
      const linked = expectCreated(await late(w, journal.id, land));
      expect(await tx.depreciationEntry.count({ where: { fixedAssetId: { in: [owned, bought, linked].map((r) => r.body.id) } } })).toBe(0);
      expect(await opening(w, { ...land, alreadyInGl: true })).toMatchObject(refused(OPENING_ACCUMULATED_TOO_HIGH));

      await tx.$executeRaw`SAVEPOINT none_check`;
      await expect(tx.$executeRaw`UPDATE fixed_assets SET depreciation_method = 'straight_line' WHERE id = ${owned.body.id}`)
        .rejects.toThrow(/fixed_assets_depreciation_accounts_check/);
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT none_check`;
    });
  });

  it('a manual journal on the asset account is refused without journal.control and warns with it', async () => {
    await inWorld(async (tx, w) => {
      const clerk = await createCapUser(tx, [], { perms: { journal: 'edit' } });
      const post = (actor: World['actor']) => callRoute(journalsRouter, 'post', '/', { ...actor, body: {
        date: `${Y}-03-10`, narration: 'IT-A4B jurnal bebas', controlReason: 'Alasan uji akun kontrol',
        items: [{ accountId: w.registers.fixedAsset.id, debit: 5 * JT, credit: 0 }, { accountId: w.accounts.cash.id, debit: 0, credit: 5 * JT }],
      } });
      expect(await post(clerk)).toMatchObject({ ...refused(ACCOUNT_CONTROL), status: 403 });
      const allowed = expectCreated(await post(w.actor));
      expect(allowed.body.warnings).toHaveLength(1);
      expectCreated(await late(w, allowed.body.id, { acquisitionCost: 5 * JT }));
    });
  });
});

d('committed race on one unregistered balance', () => {
  it('two alreadyInGl registrations at once: one passes', async () => {
    const db = prisma as unknown as Tx;
    const settings = await prisma.companySettings.findUnique({ where: { slug: 'default' }, select: { cutoverDate: true } });
    const base = await createReportWorld(db, Y);
    const assets = await createAssetAccounts(db);
    const accountIds = [assets.asset, assets.accum, assets.expense, ...Object.values(base.accounts)].map((a) => a.id);
    try {
      await setCutoverDay(db, CUTOVER);
      await prisma.$transaction((tx) => postReportJournal(tx, base, { at: CUTOVER, lines: [
        { accountId: assets.asset.id, debit: 100 * JT }, { accountId: assets.accum.id, credit: 40 * JT }, { accountId: base.accounts.capital.id, credit: 60 * JT },
      ] }));
      const claim = () => callRoute(fixedAssetsRouter, 'post', '/', { userId: base.userId, body: {
        name: 'IT-A4B Balapan', category: 'IT-A4B', acquisitionDate: `${Y - 2}-01-10`, acquisitionCost: 100 * JT, usefulLifeMonths: 60,
        assetAccountId: assets.asset.id, depreciationAccountId: assets.expense.id, accumulatedDepAccountId: assets.accum.id,
        acquisitionSource: 'OPENING', openingAccumulated: 40 * JT, remainingMonths: 36, alreadyInGl: true,
      } });
      const both = await Promise.all([claim(), claim()]);
      expect(both.map((r) => r.status).sort(), JSON.stringify(both.map((r) => r.body))).toEqual([201, 400]);
      expect(both.find((r) => r.status === 400)!.body.code).toBe(OPENING_EXCEEDS_LEDGER);
    } finally {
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
      if (settings) await prisma.companySettings.update({ where: { slug: 'default' }, data: { cutoverDate: settings.cutoverDate } });
      else await prisma.companySettings.deleteMany({ where: { slug: 'default' } });
      systemAccounts.invalidateCache();
    }
  });
});
