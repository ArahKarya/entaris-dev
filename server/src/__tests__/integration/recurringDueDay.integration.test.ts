/**
 * Integration test: recurring journals dated by due day, never twice (E8-R6, PR-10.R1a).
 * - A monthly template starting 31 January, run by the daily 02:00 WIB job: twelve journals a year
 *   dated 31 Jan, 28 Feb, 31 Mar ... 31 Dec, one in each month's profit and loss; the evening before a
 *   due day posts nothing, 02:00 WIB on the due day posts that day (31 December stays in December).
 * - A late run posts the oldest due day on its own date, one due day per run, and the schedule moves on
 *   from the due day. A due day in a closed year fails with its code and keeps the schedule.
 * - PUT nextRunDate is checked against the last due day with an active journal, not the day of the last
 *   run: the day of a late run is accepted, a posted due day is refused, a cancelled one is free again.
 * - Two runs of one template at once post one journal.
 * - Migration 20261204620000_recurring_due_day: next_run_date becomes its WIB day, the anchor day is
 *   filled in; the partial unique index refuses a second active journal of a due day and allows it
 *   once the first is cancelled; existing duplicates stop the migration with their list.
 *
 * Fixture years 2455-2456 (unique to this file). Everything runs in one rollback transaction, except
 * the race: it needs committed rows on several connections, so it creates them for real and deletes
 * them after.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type Tx } from '../helpers/routeHarness';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, createReportWorld, mapWorldCash, type ReportWorld } from '../helpers/reportFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null, client: null as PrismaClient | null }));
// The rollback transaction, or the real client while the race runs.
vi.mock('../../lib/prisma', () => {
  const harness = txPrismaProxy(state);
  return {
    prisma: new Proxy({} as PrismaClient, {
      get: (_target, key: string) => {
        if (!state.client) return (harness as unknown as Record<string, unknown>)[key];
        const value = (state.client as unknown as Record<string, unknown>)[key];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(state.client) : value;
      },
    }),
  };
});

import { runDueTemplates, runRecurringTemplate } from '../../services/recurringExecute';
import journalsRouter from '../../routes/journals';
import recurringRouter from '../../routes/recurring';
import reportsRouter from '../../routes/reports';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

const MIGRATION = join(__dirname, '../../../prisma/migrations/20261204620000_recurring_due_day');
const FOLDER_SQL = readFileSync(join(MIGRATION, 'migration.sql'), 'utf8');
const LOOSE_SQL = readFileSync(`${MIGRATION}_loose.sql`, 'utf8');

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  state.client = null;
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

async function inRollback(fn: (tx: Tx) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        await fn(tx);
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const Y = 2455;
const RENT = 7_500_000;
const MONTH_ENDS = ['01-31', '02-28', '03-31', '04-30', '05-31', '06-30', '07-31', '08-31', '09-30', '10-31', '11-30', '12-31'].map((d2) => `${Y}-${d2}`);
const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);
/** 02:00 WIB on `day`, the time of the daily job: 19:00Z the day before. */
const cronAt = (day: string) => new Date(`${day}T02:00:00.000+07:00`);
const dayOf = (at: Date) => at.toISOString().slice(0, 10);

/** The report world of 2455, plus 2456, with no other template active. */
async function world(tx: Tx): Promise<ReportWorld> {
  const w = await createReportWorld(tx, Y);
  await mapWorldCash(tx, w);
  await createFiscalYear(tx, { year: Y + 1 });
  await tx.recurringTemplate.updateMany({ where: { isActive: true }, data: { isActive: false } });
  return w;
}

const rentData = (w: Pick<ReportWorld, 'accounts'>) => ({
  narration: 'Sewa gudang',
  items: [
    { accountId: w.accounts.expense.id, debit: RENT, credit: 0 },
    { accountId: w.accounts.cash.id, debit: 0, credit: RENT },
  ],
});

/** A template written straight to the table. */
function template(tx: Tx, w: ReportWorld, over: Partial<Prisma.RecurringTemplateUncheckedCreateInput> = {}) {
  return tx.recurringTemplate.create({
    data: {
      name: 'IT-RDD Sewa', templateType: 'journal', frequency: 'monthly', dayOfMonth: 31, nextRunDate: utc(`${Y}-01-31`),
      templateData: rentData(w), createdBy: w.userId, ...over,
    },
  });
}

const journals = (db: Tx, templateId: string) =>
  db.journalEntry.findMany({ where: { sourceKey: { startsWith: `RECURRING:${templateId}:` } }, orderBy: { date: 'asc' } });
const nextRun = async (db: Tx, id: string) => (await db.recurringTemplate.findUniqueOrThrow({ where: { id } })).nextRunDate;

d('recurring journals by due day (E8-R6)', () => {
  it('31 January: twelve journals a year on the last days of the months, each in its own month report', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const created = await callRoute(recurringRouter, 'post', '/', {
        userId: w.userId,
        body: { name: 'IT-RDD Sewa', templateType: 'journal', frequency: 'monthly', nextRunDate: MONTH_ENDS[0], templateData: rentData(w) },
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body.dayOfMonth).toBe(31);
      const id: string = created.body.id;

      const dueDays = [...MONTH_ENDS, `${Y + 1}-01-31`];
      for (const day of dueDays) {
        // 23:00 WIB the evening before: not due yet.
        expect(await runDueTemplates(w.userId, new Date(cronAt(day).getTime() - 3 * 60 * 60 * 1000)), day).toEqual([]);
        expect((await runDueTemplates(w.userId, cronAt(day))).map((r) => r.outcome), day).toEqual(['posted']);
      }

      const posted = await journals(tx, id);
      expect(posted.map((j) => dayOf(j.date))).toEqual(dueDays);
      expect(posted.map((j) => j.sourceKey)).toEqual(dueDays.map((day) => `RECURRING:${id}:${day}`));
      expect(posted.filter((j) => j.fiscalYearId === w.fy.id)).toHaveLength(12);
      expect(await nextRun(tx, id)).toEqual(utc(`${Y + 1}-02-29`)); // 2456 is a leap year

      for (const end of MONTH_ENDS) {
        const pl = await callRoute(reportsRouter, 'get', '/profit-loss', { query: { startDate: `${end.slice(0, 7)}-01`, endDate: end } });
        expect(Number(pl.body.netProfit), end).toBe(-RENT);
      }
      await assertReportsAgree(tx, { day: w.fy.endDay, fyStart: w.fy.startDay });
    });
  }, 120_000);

  it('a late run posts one due day per run, each on its own date, oldest first', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const t = await template(tx, w);
      // The server was down from January until 5 April.
      for (const [i, today] of [`${Y}-04-05`, `${Y}-04-06`, `${Y}-04-07`].entries()) {
        expect((await runDueTemplates(w.userId, cronAt(today))).map((r) => r.outcome)).toEqual(['posted']);
        expect((await journals(tx, t.id)).map((j) => dayOf(j.date))).toEqual(MONTH_ENDS.slice(0, i + 1));
      }
      expect(await nextRun(tx, t.id)).toEqual(utc(`${Y}-04-30`));
      expect(await runDueTemplates(w.userId, cronAt(`${Y}-04-08`))).toEqual([]);
      await assertReportsAgree(tx, { day: `${Y}-03-31`, fyStart: w.fy.startDay });
    });
  });

  it('a due day in a closed year fails with its code: nothing posts and the schedule stays', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const t = await template(tx, w, { nextRunDate: utc(`${Y}-12-31`) });
      await tx.fiscalYear.update({ where: { id: w.fy.id }, data: { isClosed: true, closedAt: utc(`${Y + 1}-01-05`) } });

      const [run] = await runDueTemplates(w.userId, cronAt(`${Y + 1}-01-10`));
      expect(run).toMatchObject({ templateId: t.id, outcome: 'failed', code: 'PERIOD_CLOSED' });
      expect(await journals(tx, t.id)).toHaveLength(0);
      expect(await nextRun(tx, t.id)).toEqual(utc(`${Y}-12-31`));
    });
  });

  it('a new next date is refused up to the last posted due day, not up to the day of the last run', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const t = await template(tx, w, { dayOfMonth: 5, nextRunDate: utc(`${Y}-01-05`) });
      const setNext = (nextRunDate: string) =>
        callRoute(recurringRouter, 'put', '/:id', { userId: w.userId, params: { id: t.id }, body: { nextRunDate } });

      // Failing since January; the 5 May run posts 5 January. February to April were booked by hand.
      const lateDay = `${Y}-05-05`;
      expect((await runDueTemplates(w.userId, cronAt(lateDay))).map((r) => r.outcome)).toEqual(['posted']);
      expect((await journals(tx, t.id)).map((j) => dayOf(j.date))).toEqual([`${Y}-01-05`]);
      const resumed = await setNext(lateDay);
      expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
      expect((await runDueTemplates(w.userId, cronAt(lateDay))).map((r) => r.outcome)).toEqual(['posted']);
      const posted = await journals(tx, t.id);
      expect(posted.map((j) => dayOf(j.date))).toEqual([`${Y}-01-05`, lateDay]);
      expect(await nextRun(tx, t.id)).toEqual(utc(`${Y}-06-05`));

      const refused = await setNext(lateDay);
      expect(refused).toMatchObject({ status: 400, body: { code: 'RECURRING_DATE_BEFORE_LAST_RUN' } });
      expect(refused.body.error).toContain(lateDay);

      // Cancelled on the same day: the due day is free, and the corrected template posts it again.
      const accountant = await createCapUser(tx, ['doc.cancel']);
      const cancelled = await callRoute(journalsRouter, 'patch', '/:id/cancel', { ...accountant, params: { id: posted[1].id }, body: { reason: 'Salah akun' } });
      expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
      expect((await setNext(lateDay)).status).toBe(200);
      expect((await runRecurringTemplate(t.id, { userId: w.userId, now: cronAt(lateDay) })).outcome).toBe('posted');
      await assertReportsAgree(tx, { day: `${Y}-05-31`, fyStart: w.fy.startDay });
    });
  });

  it('two runs of one template at once post one journal', async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { role: 'Admin', isActive: true }, select: { id: true } });
    const tag = randomUUID().slice(0, 8);
    const ids = { accounts: [] as string[], fy: '', template: '' };
    const account = async (rootType: 'ASSET' | 'EXPENSE') => {
      const a = await prisma.account.create({ data: { name: `IT-RDD ${rootType}`, accountNumber: `IT-RDD-${rootType}-${tag}`, accountType: rootType, rootType } });
      ids.accounts.push(a.id);
      return a;
    };
    try {
      ids.fy = (await createFiscalYear(prisma as unknown as Tx, { year: Y })).id;
      const expense = await account('EXPENSE');
      const cash = await account('ASSET');
      const accounts = { expense, cash } as unknown as ReportWorld['accounts'];
      ids.template = (await prisma.recurringTemplate.create({
        data: {
          name: `IT-RDD race ${tag}`, templateType: 'journal', frequency: 'monthly', dayOfMonth: 31, nextRunDate: utc(MONTH_ENDS[0]),
          templateData: rentData({ accounts }), createdBy: admin.id,
        },
      })).id;
      state.client = prisma;

      const run = () => runRecurringTemplate(ids.template, { userId: admin.id, now: cronAt(MONTH_ENDS[0]) });
      let settled = 0;
      const runs = await prisma.$transaction(async (t) => {
        // Both runs wait on the template row, so neither is over before the other starts.
        await t.$queryRaw`SELECT id FROM recurring_templates WHERE id = ${ids.template} FOR UPDATE`;
        const both = [run(), run()].map((p) => p.finally(() => { settled += 1; }));
        await new Promise((r) => setTimeout(r, 500));
        expect(settled).toBe(0);
        return { both };
      }, { timeout: 20000 });
      const outcomes = await Promise.all(runs.both);

      expect(outcomes.map((o) => o.outcome).sort()).toEqual(['not_due', 'posted']);
      expect(await journals(prisma as unknown as Tx, ids.template)).toHaveLength(1);
      expect(Number((await prisma.account.findUniqueOrThrow({ where: { id: expense.id } })).balance)).toBe(RENT);
      expect(await nextRun(prisma as unknown as Tx, ids.template)).toEqual(utc(MONTH_ENDS[1]));
    } finally {
      state.client = null;
      if (ids.template) await prisma.recurringTemplate.delete({ where: { id: ids.template } });
      if (ids.fy) {
        await prisma.accountingLedgerEntry.deleteMany({ where: { fiscalYearId: ids.fy } });
        await prisma.journalItem.deleteMany({ where: { journalEntry: { fiscalYearId: ids.fy } } });
        await prisma.journalEntry.deleteMany({ where: { fiscalYearId: ids.fy } });
      }
      await prisma.account.deleteMany({ where: { id: { in: ids.accounts } } });
      if (ids.fy) await prisma.fiscalYear.delete({ where: { id: ids.fy } });
    }
  });
});

d('migration recurring_due_day', () => {
  it('stores the WIB day as UTC midnight and fills in the anchor day; run twice: the same rows', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const at = async (nextRunDate: string, dayOfMonth: number | null, frequency = 'monthly') =>
        (await template(tx, w, { nextRunDate: new Date(nextRunDate), dayOfMonth, frequency })).id;
      const cases: Array<[id: string, day: string, anchor: number | null]> = [
        // Advanced by the 02:00 WIB job, and typed on the form: the same due day.
        [await at(`${Y}-01-31T19:00:00.000Z`, null), `${Y}-02-01`, 1],
        [await at(`${Y}-02-01T00:00:00.000Z`, null), `${Y}-02-01`, 1],
        [await at(`${Y}-01-30T19:00:00.000Z`, 31), `${Y}-01-31`, 31],
        [await at(`${Y}-01-31T03:00:00.000Z`, null, 'quarterly'), `${Y}-01-31`, 31],
        [await at(`${Y}-12-31T00:00:00.000Z`, 5, 'yearly'), `${Y}-12-31`, 31],
        [await at(`${Y}-01-31T19:00:00.000Z`, null, 'weekly'), `${Y}-02-01`, null],
      ];
      for (let i = 0; i < 2; i++) {
        await tx.$executeRawUnsafe(FOLDER_SQL);
        for (const [id, day, dayOfMonth] of cases) {
          expect(await tx.recurringTemplate.findUniqueOrThrow({ where: { id } })).toMatchObject({ nextRunDate: utc(day), dayOfMonth });
        }
      }
    });
  });

  it('the index refuses a second active journal of a due day; existing duplicates stop the migration with a list', async () => {
    await inRollback(async (tx) => {
      const w = await world(tx);
      const t = await template(tx, w);
      const run = await runRecurringTemplate(t.id, { userId: w.userId, now: cronAt(MONTH_ENDS[0]) });
      if (run.outcome !== 'posted') throw new Error(`run ${run.outcome}`);
      const key = `RECURRING:${t.id}:${MONTH_ENDS[0]}`;

      const copy = (entryNumber: string) => tx.$executeRaw`
        INSERT INTO journal_entries (id, entry_number, date, status, fiscal_year_id, created_by, source_type, source_key, updated_at)
        SELECT ${randomUUID()}, ${entryNumber}, date, status, fiscal_year_id, created_by, source_type, source_key, now()
        FROM journal_entries WHERE id = ${run.journal.id}`;
      /** The error of `fn`, undone in a savepoint so the test transaction goes on. */
      const failure = async (fn: () => Promise<unknown>): Promise<string> => {
        await tx.$executeRawUnsafe('SAVEPOINT rdd');
        const error = await fn().then(() => null, (e: unknown) => e);
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT rdd');
        return error === null ? '' : `${(error as Error).message} ${JSON.stringify(error)}`;
      };

      expect(await failure(() => copy('IT-RDD-DUP-1'))).toMatch(/23505|unique/i);

      await tx.$executeRawUnsafe('DROP INDEX journal_entries_recurring_source_key_key');
      await copy('IT-RDD-DUP-1');
      for (const sql of [FOLDER_SQL, LOOSE_SQL]) {
        const message = await failure(() => tx.$executeRawUnsafe(sql));
        expect(message).toContain('recurring_due_day: ');
        expect(message).toContain(key);
        expect(message).toContain('IT-RDD-DUP-1');
        expect(message).toContain(run.journal.entryNumber);
      }

      // Cancelling one of the two frees the key: the index is created and the due day has one journal.
      await tx.journalEntry.update({ where: { entryNumber: 'IT-RDD-DUP-1' }, data: { status: 'Cancelled' } });
      await tx.$executeRawUnsafe(LOOSE_SQL);
      expect(await failure(() => copy('IT-RDD-DUP-2'))).toMatch(/23505|unique/i);
    });
  });
});
