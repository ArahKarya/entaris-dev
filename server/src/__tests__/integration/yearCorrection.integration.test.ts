/**
 * Integration test: correcting last year (step 12, rules 22 and 24).
 *
 * - The example of the plan: a year closed at a profit of 500 jt, lock date 28 February, a bill of 12 jt
 *   for 31 December. The Super Admin opens December, posts the bill, and the year closes again at 488 jt
 *   as -R2 with the profit before and after in the event; retained earnings of the next year follow.
 * - The window: only the days opened can be posted, whatever the lock date, the next year's locked days stay
 *   locked, and the deadline is the end of 30 April in WIB; closing again is always possible.
 * - Automatic postings go to the first open day of the running year, window or not; one a person starts stays in
 *   the reopened year. A year reopened before its last day is simply open again.
 * - correctionTarget: every row of the table in plan section 1.8.
 *
 * Rollback transactions in years of their own; only the Date clock is moved. The close checklist is stubbed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient, type FiscalYear } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/fiscalYearClose', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/fiscalYearClose')>()),
  assertCloseChecklistPasses: vi.fn(async () => undefined),
}));

import fiscalYearsRouter from '../../routes/fiscalYears';
import { CORRECTION_LOCKED, CORRECTION_REOPEN_FIRST, correctionTarget } from '../../services/correctionTarget';
import { FY_REOPEN_WINDOW } from '../../services/fiscalYearReopen';
import { DOCUMENT_RULE } from '../../services/ledger/accountGuard';
import { postJournal } from '../../services/ledger/postJournal';
import { postingDayFor } from '../../services/ledger/postingDay';
import { setPeriodLockInTx } from '../../services/periodLock';
import { invalidatePermissionCache } from '../../services/permissionService';
import { confirmUpgradeRepair } from '../../services/repair/repairApprovalRequests';
import { yearCorrectionChecks } from '../../services/step12Checks/yearCorrectionChecks';
import { systemAccounts } from '../../services/systemAccounts';
import { translateMessage } from '../../i18n/translateMessage';
import { FISCAL_YEAR_MISSING, FY_REOPEN_DEADLINE, PERIOD_CLOSED, PERIOD_LOCKED, assertPeriodsOpen } from '../../utils/periodGuard';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2531;
const NEXT = Y + 1;
const JT = 1_000_000;
let prisma: PrismaClient;
let pool: Pool;
let admin: { userId: string; role: string };

beforeAll(() => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});
afterAll(async () => {
  await prisma?.$disconnect();
  await pool?.end();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

class RollbackSentinel extends Error {}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  await prisma.$transaction(async (tx) => {
    state.tx = tx;
    invalidatePermissionCache();
    try {
      admin = await createCapUser(tx, [], { superAdmin: true });
      await fn(tx);
    } finally {
      state.tx = null;
      invalidatePermissionCache();
    }
    throw new RollbackSentinel();
  }, { timeout: 60000 }).catch((e) => { if (!(e instanceof RollbackSentinel)) throw e; });
}

/** Moves the Date clock only; `at` is an instant. */
function clock(at: string) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(at));
}

let seq = 0;
async function account(tx: Tx, rootType: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE', name: string): Promise<string> {
  const number = `IT-YC-${Date.now()}-${++seq}`;
  return (await tx.account.create({ data: { name: `IT-YC ${name}`, accountNumber: number, accountType: rootType, rootType } })).id;
}

interface Books { fy: FiscalYear; next: FiscalYear; cash: string; revenue: string; expense: string; payable: string; retained: string }

async function books(tx: Tx): Promise<Books> {
  const b = {
    fy: await createFiscalYear(tx, { year: Y }),
    next: await createFiscalYear(tx, { year: NEXT }),
    cash: await account(tx, 'ASSET', 'Kas'),
    revenue: await account(tx, 'REVENUE', 'Pendapatan'),
    expense: await account(tx, 'EXPENSE', 'Beban'),
    payable: await account(tx, 'LIABILITY', 'Hutang'),
    retained: await account(tx, 'EQUITY', 'Laba ditahan'),
  };
  const profit = await account(tx, 'EQUITY', 'Laba berjalan');
  const original = systemAccounts.getAccounts.bind(systemAccounts);
  const fake = (id: string) => [{ id, accountNumber: id, name: id }];
  vi.spyOn(systemAccounts, 'getAccounts').mockImplementation(async (role) => {
    if (role === 'CURRENT_PROFIT') return fake(profit);
    if (role === 'RETAINED_EARNINGS') return fake(b.retained);
    return original(role);
  });
  return b;
}

const post = (tx: Tx, day: string, debit: string, credit: string, amount: number) => postJournal(tx, {
  entryNumber: `IT-YC-${Date.now()}-${++seq}`,
  date: new Date(day),
  narration: 'Uji koreksi tahun lalu',
  lines: [{ accountId: debit, debit: amount, credit: 0 }, { accountId: credit, debit: 0, credit: amount }],
  sourceType: 'MANUAL',
  createdBy: admin.userId,
  accountRule: DOCUMENT_RULE,
  partyRule: 'off',
} as Parameters<typeof postJournal>[1]);

const lock = (tx: Tx, lockDate: string | null) =>
  setPeriodLockInTx(tx, { lockDate, reason: 'uji kunci', userId: admin.userId, today: `${NEXT + 2}-01-01` });
const act = (action: 'close' | 'reopen', id: string, body: unknown = {}) =>
  callRoute(fiscalYearsRouter, 'post', `/:id/${action}`, { params: { id }, body, ...admin });
const reopen = (id: string, body: Record<string, string> = {}) => act('reopen', id, { reason: 'tagihan Desember terlambat', ...body });
const codeOf = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const balance = async (tx: Tx, id: string) => Number((await tx.account.findUniqueOrThrow({ where: { id } })).balance);

/** The year closed at 500 jt with the lock date on 28 February of the next year; the clock is on 10 March. */
async function closedYear(tx: Tx): Promise<Books> {
  clock(`${NEXT}-03-10T03:00:00Z`);
  const b = await books(tx);
  await post(tx, `${Y}-06-15`, b.cash, b.revenue, 800 * JT);
  await post(tx, `${Y}-07-15`, b.expense, b.cash, 300 * JT);
  const r = await act('close', b.fy.id);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  await lock(tx, `${NEXT}-02-28`);
  return b;
}

d('correcting a closed year', () => {
  it('a late bill of 12 jt: 500 jt becomes 488 jt, closed again as -R2, and the next year opens with it', async () => {
    await inRollback(async (tx) => {
      const b = await closedYear(tx);
      expect(await balance(tx, b.retained)).toBe(500 * JT);
      const opened = await reopen(b.fy.id, { fromDay: `${Y}-12-01` });
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      const row = await tx.fiscalYear.findUniqueOrThrow({ where: { id: b.fy.id } });
      expect([row.reopenedFrom, row.reopenedUntilDay, row.reopenDeadline].map((x) => x?.toISOString().slice(0, 10)))
        .toEqual([`${Y}-12-01`, `${Y}-12-31`, `${NEXT}-04-30`]);
      expect(await balance(tx, b.retained)).toBe(0);

      await post(tx, `${Y}-12-31`, b.expense, b.payable, 12 * JT);
      expect(await codeOf(post(tx, `${Y}-11-30`, b.expense, b.payable, JT))).toBe(PERIOD_LOCKED);
      expect(await codeOf(post(tx, `${NEXT}-01-15`, b.expense, b.payable, JT))).toBe(PERIOD_LOCKED);

      expect((await act('close', b.fy.id)).status).toBe(200);
      const closes = await tx.journalEntry.findMany({ where: { fiscalYearId: b.fy.id, sourceType: 'FY_CLOSE' }, orderBy: { createdAt: 'asc' } });
      expect(closes.map((j) => [j.entryNumber, j.status])).toEqual([[`CLOSE-${b.fy.name}`, 'Cancelled'], [`CLOSE-${b.fy.name}-R2`, 'Submitted']]);
      expect(await balance(tx, b.retained)).toBe(488 * JT);
      expect(await balance(tx, b.payable)).toBe(12 * JT);
      // What the next year opens with: every active row up to 31 December.
      const opening = await tx.accountingLedgerEntry.aggregate({
        where: { accountId: b.retained, isCancelled: false, date: { lt: new Date(`${NEXT}-01-01`) } }, _sum: { credit: true, debit: true },
      });
      expect(Number(opening._sum.credit) - Number(opening._sum.debit ?? 0)).toBe(488 * JT);

      const after = await tx.fiscalYear.findUniqueOrThrow({ where: { id: b.fy.id } });
      expect(after).toMatchObject({ isClosed: true, reopenedFrom: null, reopenedUntilDay: null, reopenDeadline: null });
      const events = await tx.fiscalYearEvent.findMany({ where: { fiscalYearId: b.fy.id, action: 'close' }, orderBy: { createdAt: 'asc' } });
      expect(events.map((e) => [e.previousProfit === null ? null : Number(e.previousProfit), Number(e.profit)])).toEqual([[null, 500 * JT], [500 * JT, 488 * JT]]);
      expect((await tx.periodLock.findUniqueOrThrow({ where: { id: 1 } })).lockDate).toEqual(new Date(`${NEXT}-02-28`));
    });
  });

  it('30 April 23:59 WIB yes, 1 May 00:00 no; a year reopened in time takes no posting after it but closes', async () => {
    await inRollback(async (tx) => {
      const b = await closedYear(tx);
      clock(`${NEXT}-04-30T17:00:00Z`);
      const late = await reopen(b.fy.id);
      expect([late.status, late.body.code]).toEqual([400, FY_REOPEN_DEADLINE]);

      clock(`${NEXT}-04-30T16:59:00Z`);
      expect((await reopen(b.fy.id)).status).toBe(200);
      expect(await codeOf(post(tx, `${Y}-12-31`, b.expense, b.payable, JT))).toBe('OK');

      clock(`${NEXT}-04-30T17:00:00Z`);
      expect(await codeOf(post(tx, `${Y}-12-31`, b.expense, b.payable, JT))).toBe(FY_REOPEN_DEADLINE);
      expect((await act('close', b.fy.id)).status).toBe(200);
      expect(await balance(tx, b.retained)).toBe(499 * JT);
    });
  });

  it('a fiscal year ending 30 June may be reopened until 31 October', async () => {
    await inRollback(async (tx) => {
      const mid = await tx.fiscalYear.create({
        data: { name: `IT-YC-MID-${Date.now()}`, startDate: new Date(`${Y}-07-01`), endDate: new Date(`${NEXT}-06-30`), isClosed: true, closedAt: new Date() },
      });
      clock(`${NEXT}-10-31T17:00:00Z`);
      expect((await reopen(mid.id)).body.code).toBe(FY_REOPEN_DEADLINE);
      clock(`${NEXT}-10-31T16:59:00Z`);
      expect((await reopen(mid.id)).status).toBe(200);
    });
  });

  it('opened for December only: the other days stay shut without a lock date and with one in the middle of the year', async () => {
    await inRollback(async (tx) => {
      const b = await closedYear(tx);
      expect((await reopen(b.fy.id, { fromDay: `${Y}-12-01` })).status).toBe(200);
      for (const lockDate of [null, `${Y}-06-30`]) {
        await lock(tx, lockDate);
        for (const day of [`${Y}-03-15`, `${Y}-08-15`]) expect(await codeOf(post(tx, day, b.expense, b.payable, JT)), `${lockDate} ${day}`).toBe(PERIOD_LOCKED);
        expect(await codeOf(post(tx, `${Y}-12-15`, b.expense, b.payable, JT)), String(lockDate)).toBe('OK');
        expect(await codeOf(post(tx, `${NEXT}-01-15`, b.expense, b.payable, JT)), String(lockDate)).toBe('OK');
        // A document of the next year with a stale year id is judged by the lock date.
        expect(await codeOf(assertPeriodsOpen(tx, [{ date: new Date(`${NEXT}-01-15`), fiscalYearId: b.fy.id }], 'invoice'))).toBe('OK');
        expect(await correctionTarget(tx, `${Y}-08-15`, new Date())).toMatchObject({ kind: 'POST', day: `${Y}-12-01` });
      }
      const refused = await post(tx, `${Y}-03-15`, b.expense, b.payable, JT).then(() => '', (e: Error) => e.message);
      expect(refused).toContain(`dibuka untuk koreksi hanya ${Y}-12-01 s.d. ${Y}-12-31; jurnal bertanggal ${Y}-03-15`);
      expect(translateMessage(refused, 'en')).toContain(`is open for corrections only from ${Y}-12-01 to ${Y}-12-31; this journal dated ${Y}-03-15`);
    });
  });

  it('a correction after the opened days is refused and names them', async () => {
    await inRollback(async (tx) => {
      const b = await closedYear(tx);
      expect((await reopen(b.fy.id, { untilDay: `${Y}-03-31` })).status).toBe(200);
      const target = await correctionTarget(tx, `${Y}-12-15`, new Date());
      expect(target).toMatchObject({ kind: 'REFUSED', code: CORRECTION_LOCKED });
      expect((target as { message: string }).message).toContain(`${Y}-01-01 s.d. ${Y}-03-31`);
    });
  });

  it('a year closed by mistake before its last day opens as it was: every day, and automatic postings stay in it', async () => {
    await inRollback(async (tx) => {
      clock(`${Y}-12-20T03:00:00Z`);
      const b = await books(tx);
      await lock(tx, `${Y}-11-30`);
      expect((await act('close', b.fy.id)).status).toBe(200);
      clock(`${Y}-12-22T03:00:00Z`);
      expect((await reopen(b.fy.id, { fromDay: `${Y}-12-01` })).body.code).toBe(FY_REOPEN_WINDOW);
      const opened = await reopen(b.fy.id);
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      expect(opened.body).toMatchObject({ isClosed: false, reopenedFrom: null, reopenedUntilDay: null, reopenDeadline: null });

      const stays = { day: `${Y}-12-20`, moved: false };
      expect(await postingDayFor(tx, `${Y}-12-20`, { now: new Date() })).toMatchObject(stays);
      await tx.fiscalYear.delete({ where: { id: b.next.id } });
      expect(await postingDayFor(tx, `${Y}-12-20`, { now: new Date() })).toMatchObject(stays);
      expect(await codeOf(post(tx, `${Y}-12-22`, b.expense, b.payable, JT))).toBe('OK');
      expect(await codeOf(post(tx, `${Y}-11-30`, b.expense, b.payable, JT))).toBe(PERIOD_LOCKED);
    });
  });

  it('refuses days outside the year or in the wrong order', async () => {
    await inRollback(async (tx) => {
      const b = await closedYear(tx);
      const wrong: Record<string, string>[] = [{ fromDay: `${Y - 1}-12-31` }, { untilDay: `${NEXT}-01-01` }, { fromDay: `${Y}-12-02`, untilDay: `${Y}-12-01` }];
      for (const body of wrong) {
        expect((await reopen(b.fy.id, body)).body.code).toBe(FY_REOPEN_WINDOW);
      }
    });
  });

  it('automatic postings do not use the window: a December month goes to the first open day of the running year', async () => {
    await inRollback(async (tx) => {
      const b = await closedYear(tx);
      expect((await reopen(b.fy.id)).status).toBe(200);
      // The year of origin is open, so a caller that must keep the year (depreciation) can refuse.
      const moved = { moved: true, reason: PERIOD_CLOSED, crossesOpenYear: true };
      expect(await postingDayFor(tx, `${Y}-12-31`, { now: new Date() })).toMatchObject({ day: `${NEXT}-02-29`, ...moved });
      await lock(tx, null);
      expect(await postingDayFor(tx, `${Y}-12-31`, { now: new Date() })).toMatchObject({ day: `${NEXT}-01-01`, ...moved });
    });
  });

  it('a posting a person starts stays in the reopened year, on the opened days, until its deadline', async () => {
    await inRollback(async (tx) => {
      const b = await closedYear(tx);
      expect((await reopen(b.fy.id, { fromDay: `${Y}-11-01`, untilDay: `${Y}-11-30` })).status).toBe(200);
      const on = (day: string) => postingDayFor(tx, day, { now: new Date(), byPerson: true });
      expect(await on(`${Y}-11-15`)).toMatchObject({ day: `${Y}-11-15`, moved: false, crossesOpenYear: false });
      expect(await on(`${Y}-06-01`)).toMatchObject({ day: `${Y}-11-01`, moved: true, crossesOpenYear: false });
      expect(await codeOf(on(`${Y}-12-01`))).toBe(PERIOD_LOCKED);
      clock(`${NEXT}-04-30T17:00:00Z`);
      expect(await codeOf(on(`${Y}-11-15`))).toBe(FY_REOPEN_DEADLINE);
    });
  });

  it('an edit that moves a document out of the opened days is refused', async () => {
    await inRollback(async (tx) => {
      const b = await closedYear(tx);
      expect((await reopen(b.fy.id, { fromDay: `${Y}-12-01` })).status).toBe(200);
      const ref = (day: string) => ({ date: new Date(day), fiscalYearId: b.fy.id });
      expect(await codeOf(assertPeriodsOpen(tx, [ref(`${Y}-12-05`), ref(`${Y}-12-20`)], 'invoice'))).toBe('OK');
      expect(await codeOf(assertPeriodsOpen(tx, [ref(`${Y}-12-05`), ref(`${Y}-11-20`)], 'invoice'))).toBe(PERIOD_LOCKED);
    });
  });
});

d('correctionTarget', () => {
  const at = (day: string) => new Date(`${day}T03:00:00Z`);
  const setClosed = (tx: Tx, fy: FiscalYear, isClosed: boolean) => tx.fiscalYear.update({ where: { id: fy.id }, data: { isClosed } });

  /** The seeded and any other earlier year would be the oldest open one. */
  async function years(tx: Tx) {
    await tx.fiscalYear.updateMany({ data: { isClosed: true } });
    const [origin, middle, running] = [await createFiscalYear(tx, { year: Y }), await createFiscalYear(tx, { year: NEXT }), await createFiscalYear(tx, { year: NEXT + 1 })];
    return { origin, middle, running };
  }

  it('origin year open: the origin day, or the first open day after the lock; refused when the lock covers the year', async () => {
    await inRollback(async (tx) => {
      const { origin } = await years(tx);
      const normal = (day: string) => ({ kind: 'POST', day, contra: 'ORIGIN', originFiscalYearId: null });
      const target = () => correctionTarget(tx, `${Y}-05-10`, at(`${NEXT}-04-30`));
      expect(await target()).toEqual(normal(`${Y}-05-10`));
      await lock(tx, `${Y}-08-31`);
      expect(await target()).toEqual(normal(`${Y}-09-01`));
      await lock(tx, `${Y}-12-31`);
      expect(await target()).toMatchObject({ kind: 'REFUSED', code: CORRECTION_LOCKED });
      // A reopened year: its window passes the lock.
      await tx.fiscalYear.update({
        where: { id: origin.id },
        data: { reopenedFrom: new Date(`${Y}-12-01`), reopenedUntilDay: new Date(`${Y}-12-31`), reopenDeadline: new Date(`${NEXT}-04-30`) },
      });
      expect(await target()).toEqual(normal(`${Y}-12-01`));
      expect(await correctionTarget(tx, `${Y}-12-15`, at(`${NEXT}-04-30`))).toEqual(normal(`${Y}-12-15`));
    });
  });

  it('origin year closed: reopen first up to 30 April, against 3.2 from 1 May', async () => {
    await inRollback(async (tx) => {
      const { origin } = await years(tx);
      await setClosed(tx, origin, true);
      const inTime = await correctionTarget(tx, `${Y}-05-10`, new Date(`${NEXT}-04-30T16:59:00Z`));
      expect(inTime).toMatchObject({ kind: 'REFUSED', code: CORRECTION_REOPEN_FIRST });
      expect((inTime as { message: string }).message).toContain(`Buka kembali tahun ${origin.name} dulu`);
      expect(await correctionTarget(tx, `${Y}-05-10`, new Date(`${NEXT}-04-30T17:00:00Z`)))
        .toEqual({ kind: 'POST', day: `${NEXT}-05-01`, contra: 'RETAINED_EARNINGS', originFiscalYearId: origin.id });
    });
  });

  it('deadline passed: the last day of the oldest year still open in time, closed or never closed alike', async () => {
    await inRollback(async (tx) => {
      const { origin, middle } = await years(tx);
      const now = at(`${NEXT + 1}-01-20`);
      const expected = { kind: 'POST', day: `${NEXT}-12-31`, contra: 'RETAINED_EARNINGS', originFiscalYearId: origin.id };
      expect(await correctionTarget(tx, `${Y}-05-10`, now)).toEqual(expected); // never closed
      await setClosed(tx, origin, true);
      expect(await correctionTarget(tx, `${Y}-05-10`, now)).toEqual(expected);
      await lock(tx, `${NEXT}-11-30`);
      expect(await correctionTarget(tx, `${Y}-05-10`, now)).toEqual(expected);
      await lock(tx, `${NEXT}-12-31`);
      expect(await correctionTarget(tx, `${Y}-05-10`, now)).toMatchObject({ kind: 'REFUSED', code: CORRECTION_LOCKED });
      // The middle year closed: the running year, today.
      await setClosed(tx, middle, true);
      expect(await correctionTarget(tx, `${Y}-05-10`, now)).toEqual({ ...expected, day: `${NEXT + 1}-01-20` });
    });
  });

  it('before the first fiscal year: against 3.2 without a year of origin; a year still to be created is refused', async () => {
    await inRollback(async (tx) => {
      const { running } = await years(tx);
      const first = await tx.fiscalYear.findFirstOrThrow({ orderBy: { startDate: 'asc' } });
      const before = `${first.startDate.getUTCFullYear() - 1}-06-30`;
      expect(await correctionTarget(tx, before, at(`${NEXT + 1}-01-20`)))
        .toEqual({ kind: 'POST', day: `${NEXT}-12-31`, contra: 'RETAINED_EARNINGS', originFiscalYearId: null });
      expect(await correctionTarget(tx, `${running.startDate.getUTCFullYear() + 1}-01-05`, at(`${NEXT + 1}-12-20`)))
        .toMatchObject({ kind: 'REFUSED', code: FISCAL_YEAR_MISSING });
    });
  });
});

d('what the close and the month check report', () => {
  it('a repair of the upgrade until a Super Admin confirms it; a past year open from the month of its deadline', async () => {
    await inRollback(async (tx) => {
      await tx.fiscalYear.updateMany({ where: { isClosed: false }, data: { isClosed: true } });
      const { fy, next } = await books(tx);
      const find = (id: string) => [...yearCorrectionChecks.yearClose, ...yearCorrectionChecks.monthEnd].find((c) => c.id === id)!;
      const year = { ...fy, startDay: '', endDay: '', gte: fy.startDate, lt: fy.endDate };
      const labels = async (id: string, of = year) => (await find(id).run(tx, of)).items.map((i) => [i.label, i.date]);

      const repair = await tx.repairApproval.create({ data: {
        script: 'e1-uji', action: 'run', planHash: 'a', approvalHash: 'a', rowCount: 1, summary: 'uji', manifest: {}, requestedBy: admin.userId, source: 'upgrade', memoNumber: 'MEMO-01', requestedAt: new Date(`${Y}-05-02T03:00:00Z`),
      } });
      expect(await labels('repairs-unconfirmed')).toContainEqual(['e1-uji MEMO-01', `${Y}-05-02`]);
      await confirmUpgradeRepair(tx, { id: repair.id, actor: { userId: admin.userId } });
      expect(await labels('repairs-unconfirmed')).not.toContainEqual(['e1-uji MEMO-01', `${Y}-05-02`]);

      const running = { ...next, startDay: '', endDay: '', gte: next.startDate, lt: next.endDate };
      clock(`${NEXT}-03-31T10:00:00Z`);
      expect(await labels('past-year-open', running)).toEqual([]);
      clock(`${NEXT}-03-31T17:00:00Z`);
      expect(await labels('past-year-open', running)).toEqual([[fy.name, `${NEXT}-04-30`]]);
      await tx.fiscalYear.update({ where: { id: fy.id }, data: { isClosed: true } });
      expect(await labels('past-year-open', running)).toEqual([]);
    });
  });
});
