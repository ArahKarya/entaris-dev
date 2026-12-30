/**
 * Integration test: the posting day of a journal whose own day sits in a locked or closed period
 * (services/ledger/postingDay.ts, 10.F2). An open day stays; a locked or closed one moves to the
 * first day of the open period; neither may lie past `now`; a year that does not exist is not skipped.
 *
 * Fixture years 2433-2434 (2432 = the year that does not exist). Everything, the global lock row
 * included, changes only inside a rollback transaction, and `now` is always passed in.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import type { Tx } from '../helpers/routeHarness';
import { closedThenOpenYears, createFiscalYear } from '../helpers/periodFixture';
import { setPeriodLockInTx } from '../../services/periodLock';
import { postingDayFor } from '../../services/ledger/postingDay';
import { startOfBusinessDay } from '../../utils/businessDate';
import { BusinessError } from '../../utils/errors';
import { FISCAL_YEAR_MISSING, PERIOD_CLOSED, PERIOD_LOCKED, assertPeriodOpen } from '../../utils/periodGuard';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const Y = 2433;
const NEXT = Y + 1;

let prisma: PrismaClient;
let pool: Pool;
let adminId: string;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
  const user = await prisma.user.findFirst({ where: { role: 'Admin', isActive: true } });
  if (!user) throw new Error('No admin user.');
  adminId = user.id;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      await fn(tx);
      throw new RollbackSentinel();
    }, { timeout: 30000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

/** Sets the lock date (null = no lock) inside the rollback transaction. */
const setLock = (tx: Tx, lockDate: string | null) =>
  setPeriodLockInTx(tx, { lockDate, reason: 'Uji tanggal posting', userId: adminId, today: `${NEXT}-12-31` });

/** 10:00 WIB on a day. */
const at = (day: string) => new Date(`${day}T03:00:00Z`);

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof BusinessError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
}

const guardCode = (tx: Tx, day: string) => codeOf(assertPeriodOpen(tx, { date: startOfBusinessDay(day) }, 'jurnal'));

d('postingDayFor', () => {
  it('keeps the origin day when its period is open, with or without a lock before it', async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      const stays = (day: string) => ({ day, moved: false, originDay: day, reason: null, crossesOpenYear: false });
      await setLock(tx, null);
      expect(await postingDayFor(tx, `${Y}-03-15`, { now: at(`${Y}-06-15`) })).toEqual(stays(`${Y}-03-15`));
      expect(await postingDayFor(tx, `${Y}-12-31`, { now: at(`${NEXT}-01-10`) })).toEqual(stays(`${Y}-12-31`));
      await setLock(tx, `${Y}-04-30`);
      expect(await postingDayFor(tx, `${Y}-05-01`, { now: at(`${Y}-06-15`) })).toEqual(stays(`${Y}-05-01`));
      expect(await guardCode(tx, `${Y}-05-01`)).toBe('NO_ERROR');
    });
  });

  it('moves a locked day to the first day after the lock: lock 30 Apr, origin 15 Mar -> 1 May', async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      await setLock(tx, `${Y}-04-30`);
      const moved = { day: `${Y}-05-01`, moved: true, reason: 'PERIOD_LOCKED', crossesOpenYear: false };
      expect(await postingDayFor(tx, `${Y}-03-15`, { now: at(`${Y}-06-15`) })).toEqual({ ...moved, originDay: `${Y}-03-15` });
      expect(await postingDayFor(tx, `${Y}-04-30`, { now: at(`${Y}-05-01`) })).toEqual({ ...moved, originDay: `${Y}-04-30` });
      expect(await guardCode(tx, `${Y}-03-15`)).toBe(PERIOD_LOCKED);
      expect(await guardCode(tx, `${Y}-05-01`)).toBe('NO_ERROR');
    });
  });

  it("moveTo 'today' dates a moved journal today, leaves an open day alone and still waits for an open period", async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      await setLock(tx, `${Y}-04-30`);
      const opts = { now: at(`${Y}-06-15`), moveTo: 'today' as const };
      expect(await postingDayFor(tx, `${Y}-03-15`, opts)).toEqual({ day: `${Y}-06-15`, moved: true, originDay: `${Y}-03-15`, reason: 'PERIOD_LOCKED', crossesOpenYear: false });
      expect(await postingDayFor(tx, `${Y}-05-20`, opts)).toMatchObject({ day: `${Y}-05-20`, moved: false });
      expect(await codeOf(postingDayFor(tx, `${Y}-03-15`, { ...opts, now: at(`${Y}-04-20`) }))).toBe(PERIOD_LOCKED);
      expect(await codeOf(postingDayFor(tx, `${Y}-03-15`, { ...opts, now: at(`${NEXT}-01-05`) }))).toBe(FISCAL_YEAR_MISSING);
    });
  });

  it('moves out of a closed year without a lock: origin 24 Dec -> 1 Jan of the next open year', async () => {
    await inRollback(async (tx) => {
      await closedThenOpenYears(tx, Y);
      const moved = { day: `${NEXT}-01-01`, moved: true, originDay: `${Y}-12-24`, reason: 'PERIOD_CLOSED', crossesOpenYear: false };
      await setLock(tx, null);
      expect(await postingDayFor(tx, `${Y}-12-24`, { now: at(`${NEXT}-01-15`) })).toEqual(moved);
      expect(await guardCode(tx, `${Y}-12-24`)).toBe(PERIOD_CLOSED);
      expect(await guardCode(tx, `${NEXT}-01-01`)).toBe('NO_ERROR');

      // A lock earlier in the closed year changes nothing; one in the new year moves it further.
      await setLock(tx, `${Y}-04-30`);
      expect(await postingDayFor(tx, `${Y}-12-24`, { now: at(`${NEXT}-01-15`) })).toEqual(moved);
      await setLock(tx, `${NEXT}-01-31`);
      expect(await postingDayFor(tx, `${Y}-12-24`, { now: at(`${NEXT}-02-15`) })).toEqual({ ...moved, day: `${NEXT}-02-01` });
    });
  });

  it('reports crossesOpenYear when the lock reaches 31 Dec of a year that is still open', async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      await createFiscalYear(tx, { year: NEXT });
      await setLock(tx, `${Y}-12-31`);
      expect(await postingDayFor(tx, `${Y}-12-24`, { now: at(`${NEXT}-01-15`) })).toEqual({
        day: `${NEXT}-01-01`, moved: true, originDay: `${Y}-12-24`, reason: 'PERIOD_LOCKED', crossesOpenYear: true,
      });
    });
  });

  it('refuses with PERIOD_LOCKED while the first open day is after today, by the WIB day of now', async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      await createFiscalYear(tx, { year: NEXT });
      await setLock(tx, `${Y}-06-30`);
      expect(await codeOf(postingDayFor(tx, `${Y}-03-15`, { now: at(`${Y}-06-15`) }))).toBe(PERIOD_LOCKED);

      // 1 Jan starts at 17:00Z on 31 Dec.
      await setLock(tx, `${Y}-12-31`);
      expect(await codeOf(postingDayFor(tx, `${Y}-12-24`, { now: new Date(`${Y}-12-31T16:59:59Z`) }))).toBe(PERIOD_LOCKED);
      expect((await postingDayFor(tx, `${Y}-12-24`, { now: new Date(`${Y}-12-31T17:00:00Z`) })).day).toBe(`${NEXT}-01-01`);
    });
  });

  it('refuses an origin day after today although its period is open and the guard would accept it', async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      await setLock(tx, null);
      expect(await guardCode(tx, `${Y}-03-01`)).toBe('NO_ERROR');
      expect(await codeOf(postingDayFor(tx, `${Y}-03-01`, { now: at(`${Y}-02-15`) }))).toBe(PERIOD_LOCKED);
      await setLock(tx, `${Y}-01-31`);
      expect(await codeOf(postingDayFor(tx, `${Y}-03-01`, { now: at(`${Y}-02-15`) }))).toBe(PERIOD_LOCKED);

      // 1 Mar starts at 17:00Z on 28 Feb.
      expect(await codeOf(postingDayFor(tx, `${Y}-03-01`, { now: new Date(`${Y}-02-28T16:59:59Z`) }))).toBe(PERIOD_LOCKED);
      expect(await postingDayFor(tx, `${Y}-03-01`, { now: new Date(`${Y}-02-28T17:00:00Z`) })).toEqual({
        day: `${Y}-03-01`, moved: false, originDay: `${Y}-03-01`, reason: null, crossesOpenYear: false,
      });
    });
  });

  it('refuses a day whose fiscal year does not exist instead of moving it, locked or not', async () => {
    await inRollback(async (tx) => {
      await createFiscalYear(tx, { year: Y });
      await setLock(tx, null);
      expect(await codeOf(postingDayFor(tx, `${Y - 1}-12-24`, { now: at(`${Y}-06-15`) }))).toBe(FISCAL_YEAR_MISSING);
      await setLock(tx, `${Y}-04-30`);
      expect(await codeOf(postingDayFor(tx, `${Y - 1}-12-24`, { now: at(`${Y}-06-15`) }))).toBe(FISCAL_YEAR_MISSING);
      expect(await codeOf(postingDayFor(tx, `${NEXT}-01-05`, { now: at(`${NEXT}-01-10`) }))).toBe(FISCAL_YEAR_MISSING);
    });
  });
});
