/**
 * Integration test: catch-up, locked periods and end date of recurring templates (E8-R6, PR-10.R1b).
 * - Three missed months post three journals on their own dates in one run; four post nothing until
 *   Finance confirms them (RECURRING_BACKLOG, POST /:id/catch-up with its preview). Daily: 7, not 8.
 * - A due day in a locked month or a closed year posts on the first day of the open period, names its
 *   due day in the narration, keeps it in the sourceKey, and Finance is notified.
 * - The first failing due day stops the template: the next one is not posted before it.
 * - occurrenceDate posts a past due day whose journal was cancelled or that the schedule once jumped
 *   over; a due day already covered by a journal keyed on its later run day posts nothing. A posted due
 *   day stays valid after the schedule is re-anchored; one near another journal needs a confirmation,
 *   and so does one near an old journal without a key that looks like this template's.
 * - The end date switches the template off after its last due day; switching a template back on after
 *   its next due day has passed needs a new date.
 *
 * Fixture years 2457-2459 (unique to this file). Everything, the period lock included, runs in one
 * rollback transaction per test, and the clock is always the fixture's.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaClient, type Prisma } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { callRoute, txPrismaProxy, type RouteResult, type Tx } from '../helpers/routeHarness';
import { translateMessage } from '../../i18n/translateMessage';
import { createFiscalYear } from '../helpers/periodFixture';
import { createCapUser } from '../helpers/rbacFixture';
import { assertReportsAgree, createReportWorld, mapWorldCash, type ReportWorld } from '../helpers/reportFixture';

const state = vi.hoisted(() => ({ tx: null as Tx | null }));
vi.mock('../../lib/prisma', () => ({ prisma: txPrismaProxy(state) }));
vi.mock('../../services/telegramService', () => ({
  isPersonalTelegramOn: vi.fn(async () => false),
  pushTelegram: vi.fn(async () => undefined),
  pushTelegramToUser: vi.fn(async () => undefined),
}));

import { executeJournalTemplateInTx, runDueTemplates, runOccurrence, runRecurringTemplate } from '../../services/recurringExecute';
import { RECURRING_FAILED_NOTIFICATION, RECURRING_MOVED_NOTIFICATION } from '../../services/recurringNotices';
import { setPeriodLockInTx } from '../../services/periodLock';
import { voidJournalInTx } from '../../utils/journalCancel';
import recurringRouter from '../../routes/recurring';

const hasDb = !!process.env.DATABASE_URL;
const d = hasDb ? describe : describe.skip;

let prisma: PrismaClient;
let pool: Pool;

beforeAll(async () => {
  if (!hasDb) return;
  pool = new Pool({ connectionString: process.env.DATABASE_URL });
  prisma = new PrismaClient({ adapter: new PrismaPg(pool as any) });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
  if (pool) await pool.end();
});

class RollbackSentinel extends Error {
  constructor() { super('rollback'); this.name = 'RollbackSentinel'; }
}

const Y = 2457;
const RENT = 7_500_000;
const utc = (day: string) => new Date(`${day}T00:00:00.000Z`);
/** 02:00 WIB on `day`, the time of the daily job. */
const cronAt = (day: string) => new Date(`${day}T02:00:00.000+07:00`);
const dayOf = (at: Date) => at.toISOString().slice(0, 10);

interface Fixture { tx: Tx; w: ReportWorld; financeId: string }

/** The report world of 2457 plus the given later years, no other template active, no period lock. */
async function inWorld(laterYears: number[], fn: (f: Fixture) => Promise<void>) {
  try {
    await prisma.$transaction(async (tx) => {
      state.tx = tx;
      try {
        const w = await createReportWorld(tx, Y);
        await mapWorldCash(tx, w);
        for (const year of laterYears) await createFiscalYear(tx, { year });
        await tx.recurringTemplate.updateMany({ where: { isActive: true }, data: { isActive: false } });
        await lock(tx, w, null);
        const finance = await tx.user.create({
          data: { username: 'it-rcu-akt', fullName: 'IT-RCU Akuntan', email: 'it-rcu-akt@test.invalid', passwordHash: '-', role: 'Accountant' },
        });
        await fn({ tx, w, financeId: finance.id });
      } finally {
        state.tx = null;
      }
      throw new RollbackSentinel();
    }, { timeout: 120000 });
  } catch (e) {
    if (!(e instanceof RollbackSentinel)) throw e;
  }
}

const lock = (tx: Tx, w: ReportWorld, lockDate: string | null) =>
  setPeriodLockInTx(tx, { lockDate, reason: 'Uji jurnal berulang', userId: w.userId, today: `${Y + 2}-12-31` });

function template({ tx, w }: Fixture, over: Partial<Prisma.RecurringTemplateUncheckedCreateInput> = {}) {
  return tx.recurringTemplate.create({
    data: {
      name: 'IT-RCU Sewa', templateType: 'journal', frequency: 'monthly', dayOfMonth: 31, nextRunDate: utc(`${Y}-01-31`), createdBy: w.userId,
      templateData: {
        narration: 'Sewa gudang',
        items: [
          { accountId: w.accounts.expense.id, debit: RENT, credit: 0 },
          { accountId: w.accounts.cash.id, debit: 0, credit: RENT },
        ],
      },
      ...over,
    },
  });
}

const journals = (tx: Tx, templateId: string) => tx.journalEntry.findMany({
  where: { sourceKey: { startsWith: `RECURRING:${templateId}:` }, status: { not: 'Cancelled' } }, orderBy: { sourceKey: 'asc' }, include: { items: true },
});
/** [due day in the sourceKey, journal date] of the active journals. */
const posted = async (tx: Tx, templateId: string) => (await journals(tx, templateId)).map((j) => [j.sourceKey!.split(':')[2], dayOf(j.date)]);
const onOwnDay = (...days: string[]) => days.map((day) => [day, day]);
const reload = (tx: Tx, id: string) => tx.recurringTemplate.findUniqueOrThrow({ where: { id } });
const notices = (f: Fixture, type: string, templateId: string) =>
  f.tx.notification.findMany({ where: { type, userId: f.financeId, metadata: { path: ['templateId'], equals: templateId } } });

/** A route call at 10:00 WIB on `day`: only Date is faked, so the database driver keeps its timers. */
async function routeAt(day: string, ...args: Parameters<typeof callRoute> extends [unknown, ...infer R] ? R : never): Promise<RouteResult> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${day}T10:00:00.000+07:00`));
  try {
    return await callRoute(recurringRouter, ...args);
  } finally {
    vi.useRealTimers();
  }
}

d('automatic catch-up', () => {
  it('server down for three months: three journals on their own dates in one run', async () => {
    await inWorld([], async (f) => {
      const t = await template(f);
      const [run, ...others] = await runDueTemplates(f.w.userId, cronAt(`${Y}-04-05`));
      expect(others).toHaveLength(0);
      expect(run).toMatchObject({ templateId: t.id, outcome: 'posted', posted: 3 });
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(`${Y}-01-31`, `${Y}-02-28`, `${Y}-03-31`));
      expect(await reload(f.tx, t.id)).toMatchObject({ nextRunDate: utc(`${Y}-04-30`), lastError: null, isActive: true });
      expect(await notices(f, RECURRING_MOVED_NOTIFICATION, t.id)).toHaveLength(0);
      expect(await runDueTemplates(f.w.userId, cronAt(`${Y}-04-06`))).toEqual([]);
      await assertReportsAgree(f.tx, { day: `${Y}-03-31`, fyStart: f.w.fy.startDay });
    });
  });

  it('four months waiting: nothing posts until Finance confirms the previewed list', async () => {
    await inWorld([], async (f) => {
      const t = await template(f);
      const today = `${Y}-05-05`;
      const due = [`${Y}-01-31`, `${Y}-02-28`, `${Y}-03-31`, `${Y}-04-30`];
      const [run] = await runDueTemplates(f.w.userId, cronAt(today));
      expect(run).toMatchObject({ outcome: 'failed', posted: 0, code: 'RECURRING_BACKLOG' });
      expect(await posted(f.tx, t.id)).toEqual([]);
      expect(await reload(f.tx, t.id)).toMatchObject({ nextRunDate: utc(due[0]), lastError: run.error });
      const [notice, ...more] = await notices(f, RECURRING_FAILED_NOTIFICATION, t.id);
      expect(more).toHaveLength(0);
      expect(notice.message).toContain('menunggu konfirmasi');

      const list = await routeAt(today, 'get', '/', { userId: f.w.userId });
      expect(list.body.data.find((r: { id: string }) => r.id === t.id).overdueCount).toBe(4);

      const catchUp = (user: { userId: string; role: string }, body: unknown) => routeAt(today, 'post', '/:id/catch-up', { ...user, params: { id: t.id }, body });
      const finance = await createCapUser(f.tx, ['doc.cancel']);
      expect((await catchUp(await createCapUser(f.tx, []), { until: today })).status).toBe(403);
      expect((await catchUp(finance, {})).status).toBe(400);
      expect((await catchUp(finance, { until: `${Y}-05-06` })).body.code).toBe('RECURRING_DATE_INVALID');

      const preview = await catchUp(finance, { dryRun: true });
      expect(preview.body).toMatchObject({ dryRun: true, until: due[3], total: 4, truncated: false });
      expect(preview.body.rows).toEqual(due.map((day) => ({ dueDay: day, postingDay: day, moved: false, code: null, error: null })));
      expect(await posted(f.tx, t.id)).toEqual([]);

      // Confirmed in two steps: up to March, then the rest.
      const first = await catchUp(finance, { until: due[2] });
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(first.body).toMatchObject({ success: true, failed: null, remaining: 0 });
      expect(first.body.posted.map((p: { dueDay: string }) => p.dueDay)).toEqual(due.slice(0, 3));
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(...due.slice(0, 3)));
      expect((await catchUp(finance, { until: preview.body.until })).body.posted).toHaveLength(1);
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(...due));
      expect(await reload(f.tx, t.id)).toMatchObject({ nextRunDate: utc(`${Y}-05-31`), lastError: null });
      expect((await catchUp(finance, { until: today })).body.code).toBe('RECURRING_NOT_DUE');
      await assertReportsAgree(f.tx, { day: `${Y}-04-30`, fyStart: f.w.fy.startDay });
    });
  });

  it('moving the next date past the backlog clears its error', async () => {
    await inWorld([], async (f) => {
      const t = await template(f);
      const today = `${Y}-05-05`;
      await runDueTemplates(f.w.userId, cronAt(today));
      expect((await reload(f.tx, t.id)).lastError).not.toBeNull();
      const put = (body: unknown) => routeAt(today, 'put', '/:id', { userId: f.w.userId, params: { id: t.id }, body });
      expect((await put({ name: 'IT-RCU Sewa 2', nextRunDate: `${Y}-01-31` })).status).toBe(200);
      expect((await reload(f.tx, t.id)).lastError).not.toBeNull();
      expect((await put({ nextRunDate: `${Y}-05-31` })).status).toBe(200);
      expect(await reload(f.tx, t.id)).toMatchObject({ nextRunDate: utc(`${Y}-05-31`), lastError: null, lastErrorAt: null });
    });
  });

  it('daily: five days behind catch up, seven are the most, eight wait', async () => {
    await inWorld([], async (f) => {
      const t = await template(f, { frequency: 'daily', dayOfMonth: null, nextRunDate: utc(`${Y}-03-01`) });
      const run = async (day: string) => (await runDueTemplates(f.w.userId, cronAt(day)))[0];
      expect(await run(`${Y}-03-05`)).toMatchObject({ outcome: 'posted', posted: 5 });
      expect(await run(`${Y}-03-13`)).toMatchObject({ outcome: 'failed', posted: 0, code: 'RECURRING_BACKLOG' }); // 6-13 March
      expect(await posted(f.tx, t.id)).toHaveLength(5);
      expect(await run(`${Y}-03-12`)).toMatchObject({ outcome: 'posted', posted: 7 });
      expect(await reload(f.tx, t.id)).toMatchObject({ nextRunDate: utc(`${Y}-03-13`), lastError: null });
    });
  });

  it('a failure on the second due day keeps the third one waiting', async () => {
    await inWorld([Y + 2], async (f) => { // no fiscal year 2458
      const t = await template(f, { frequency: 'yearly', dayOfMonth: 10, nextRunDate: utc(`${Y}-06-10`) });
      const [run] = await runDueTemplates(f.w.userId, cronAt(`${Y + 2}-06-15`));
      expect(run).toMatchObject({ outcome: 'failed', posted: 1, code: 'FISCAL_YEAR_MISSING' });
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(`${Y}-06-10`));
      const after = await reload(f.tx, t.id);
      expect(after.nextRunDate).toEqual(utc(`${Y + 1}-06-10`));
      expect(after.lastError).toContain(`${Y + 1}-06-10`);

      // The year is created: the next run catches up, in order.
      await createFiscalYear(f.tx, { year: Y + 1 });
      expect((await runDueTemplates(f.w.userId, cronAt(`${Y + 2}-06-16`)))[0]).toMatchObject({ outcome: 'posted', posted: 2 });
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(`${Y}-06-10`, `${Y + 1}-06-10`, `${Y + 2}-06-10`));
    });
  });
});

d('locked and closed periods (open question #10)', () => {
  it('February locked: dated 1 March, naming 28 February in the narration and the sourceKey', async () => {
    await inWorld([], async (f) => {
      await lock(f.tx, f.w, `${Y}-02-28`);
      const t = await template(f, { nextRunDate: utc(`${Y}-02-28`) });
      expect((await runDueTemplates(f.w.userId, cronAt(`${Y}-04-02`)))[0]).toMatchObject({ outcome: 'posted', posted: 2 });
      const [feb, mar] = await journals(f.tx, t.id);
      expect(feb).toMatchObject({ date: utc(`${Y}-03-01`), sourceKey: `RECURRING:${t.id}:${Y}-02-28`, narration: `Sewa gudang (periode asal ${Y}-02-28)` });
      expect(mar).toMatchObject({ date: utc(`${Y}-03-31`), sourceKey: `RECURRING:${t.id}:${Y}-03-31`, narration: 'Sewa gudang' });
      expect((await reload(f.tx, t.id)).nextRunDate).toEqual(utc(`${Y}-04-30`));

      const moved = await notices(f, RECURRING_MOVED_NOTIFICATION, t.id);
      expect(moved).toHaveLength(1);
      expect(moved[0].message).toContain(`${Y}-02-28 -> ${Y}-03-01 (${feb.entryNumber})`);
      expect(moved[0].message).not.toContain(mar.entryNumber);
      await assertReportsAgree(f.tx, { day: `${Y}-03-31`, fyStart: f.w.fy.startDay });
    });
  });

  it('closed year without a lock: dated 1 January of the open year', async () => {
    await inWorld([Y + 1], async (f) => {
      const t = await template(f, { nextRunDate: utc(`${Y}-12-31`) });
      await f.tx.fiscalYear.update({ where: { id: f.w.fy.id }, data: { isClosed: true, closedAt: utc(`${Y + 1}-01-05`) } });
      expect((await runDueTemplates(f.w.userId, cronAt(`${Y + 1}-01-10`)))[0]).toMatchObject({ outcome: 'posted', posted: 1 });
      expect(await posted(f.tx, t.id)).toEqual([[`${Y}-12-31`, `${Y + 1}-01-01`]]);
      expect((await notices(f, RECURRING_MOVED_NOTIFICATION, t.id))[0].message).not.toContain('masih terbuka');
    });
  });

  it('a year reopened for corrections: the notice does not send the reader to the period lock', async () => {
    await inWorld([Y + 1], async (f) => {
      const t = await template(f, { nextRunDate: utc(`${Y}-12-31`) });
      await f.tx.fiscalYear.update({ where: { id: f.w.fy.id }, data: { isClosed: false, reopenedFrom: utc(`${Y}-12-01`), reopenedUntilDay: utc(`${Y}-12-31`), reopenDeadline: utc(`${Y + 1}-04-30`) } });
      expect((await runDueTemplates(f.w.userId, cronAt(`${Y + 1}-01-10`)))[0]).toMatchObject({ outcome: 'posted', posted: 1 });
      expect(await posted(f.tx, t.id)).toEqual([[`${Y}-12-31`, `${Y + 1}-01-01`]]);
      const [{ message }] = await notices(f, RECURRING_MOVED_NOTIFICATION, t.id);
      expect(message).toContain('sedang dibuka kembali untuk koreksi');
      expect(message).not.toContain('kunci periode,');
      expect(translateMessage(message, 'en')).toContain('reopened for corrections');
    });
  });

  it('one run moves journals of a reopened year and of an open one: each gets its own way back', async () => {
    await inWorld([Y + 1, Y + 2], async (f) => {
      const t = await template(f, { frequency: 'yearly', dayOfMonth: 31, nextRunDate: utc(`${Y}-12-31`) });
      await f.tx.fiscalYear.update({ where: { id: f.w.fy.id }, data: { isClosed: false, reopenedFrom: utc(`${Y}-12-01`), reopenedUntilDay: utc(`${Y}-12-31`), reopenDeadline: utc(`${Y + 2}-04-30`) } });
      await lock(f.tx, f.w, `${Y + 1}-12-31`);
      expect((await runDueTemplates(f.w.userId, cronAt(`${Y + 2}-01-10`)))[0]).toMatchObject({ outcome: 'posted', posted: 2 });
      expect(await posted(f.tx, t.id)).toEqual([[`${Y}-12-31`, `${Y + 2}-01-01`], [`${Y + 1}-12-31`, `${Y + 2}-01-01`]]);
      const [inReopened, inOpen] = await journals(f.tx, t.id);
      const [{ message }] = await notices(f, RECURRING_MOVED_NOTIFICATION, t.id);
      expect(message).toContain(`Jurnal ${inReopened!.entryNumber} berasal dari tahun buku yang sedang dibuka kembali untuk koreksi`);
      expect(message).toContain(`Jurnal ${inOpen!.entryNumber} berasal dari tahun buku yang masih terbuka: bila jurnalnya harus masuk tahun itu, batalkan jurnalnya, mundurkan kunci periode`);
      const english = translateMessage(message, 'en');
      expect(english).toContain(`Journals ${inReopened!.entryNumber} come from a fiscal year reopened for corrections`);
      expect(english).toContain(`Journals ${inOpen!.entryNumber} come from a fiscal year that is still open`);
    });
  });

  it('31 December locked while its year is open: moves with a warning; a lock past today waits', async () => {
    await inWorld([Y + 1], async (f) => {
      await lock(f.tx, f.w, `${Y}-12-31`);
      const t = await template(f, { nextRunDate: utc(`${Y}-12-31`) });
      expect((await runDueTemplates(f.w.userId, cronAt(`${Y}-12-31`)))[0]).toMatchObject({ outcome: 'failed', code: 'PERIOD_LOCKED' });
      expect((await runRecurringTemplate(t.id, { userId: f.w.userId, now: cronAt(`${Y + 1}-01-02`) })).outcome).toBe('posted');
      expect(await posted(f.tx, t.id)).toEqual([[`${Y}-12-31`, `${Y + 1}-01-01`]]);
      expect((await notices(f, RECURRING_MOVED_NOTIFICATION, t.id))[0].message).toContain('Tahun buku asalnya masih terbuka');
    });
  });
});

d('occurrenceDate', () => {
  const execute = (f: Fixture, id: string, day: string, occurrenceDate: string) =>
    routeAt(day, 'post', '/:id/execute', { userId: f.w.userId, params: { id }, body: { occurrenceDate } });

  it('posts February again once its journal is cancelled, and leaves the schedule alone', async () => {
    await inWorld([], async (f) => {
      const t = await template(f);
      const today = `${Y}-04-05`;
      await runDueTemplates(f.w.userId, cronAt(today));
      const feb = `${Y}-02-28`;
      expect((await execute(f, t.id, today, feb)).body).toMatchObject({ success: false, code: 'RECURRING_ALREADY_RAN' });

      const listed = async () => (await routeAt(today, 'get', '/', { userId: f.w.userId })).body.data
        .find((r: { id: string }) => r.id === t.id).cancelledDueDays;
      expect(await listed()).toEqual([]);
      const journal = (await journals(f.tx, t.id))[1];
      expect(await voidJournalInTx(f.tx, journal)).toBe(true);
      expect(await listed()).toEqual([feb]);
      // Past the end date the day is refused, so it is not offered either.
      await f.tx.recurringTemplate.update({ where: { id: t.id }, data: { endDate: utc(`${Y}-02-15`) } });
      expect(await listed()).toEqual([]);
      await f.tx.recurringTemplate.update({ where: { id: t.id }, data: { endDate: null } });
      const again = await execute(f, t.id, today, feb);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body).toMatchObject({ success: true, result: { sourceKey: `RECURRING:${t.id}:${feb}` } });
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(`${Y}-01-31`, feb, `${Y}-03-31`));
      expect((await reload(f.tx, t.id)).nextRunDate).toEqual(utc(`${Y}-04-30`));
      expect(await listed()).toEqual([]);

      // Not a due day, not passed yet, not a date at all, before the template existed.
      for (const day of [`${Y}-02-27`, `${Y}-04-30`]) expect((await execute(f, t.id, today, day)).body.code, day).toBe('RECURRING_OCCURRENCE_INVALID');
      expect((await execute(f, t.id, today, `${Y}-02-30`)).body.code).toBe('RECURRING_DATE_INVALID');
      const later = await template(f, { nextRunDate: utc(`${Y}-04-30`), createdAt: utc(`${Y}-02-15`) });
      expect((await execute(f, later.id, today, `${Y}-01-31`)).body.code).toBe('RECURRING_OCCURRENCE_INVALID');
      expect((await reload(f.tx, later.id)).lastError).toBeNull();
      await assertReportsAgree(f.tx, { day: `${Y}-03-31`, fyStart: f.w.fy.startDay });
    });
  });

  it('posts the February an old schedule jumped over; March, keyed on its run day, is covered', async () => {
    await inWorld([], async (f) => {
      const t = await template(f, { nextRunDate: utc(`${Y}-04-30`) });
      const now = cronAt(`${Y}-04-05`);
      // Before E8-R6: January on its day, then 31 March, run and keyed a day late.
      await executeJournalTemplateInTx(f.tx, t, { userId: f.w.userId, dueDay: `${Y}-01-31`, now });
      await executeJournalTemplateInTx(f.tx, t, { userId: f.w.userId, dueDay: `${Y}-04-01`, now });
      const run = (day: string) => runOccurrence(t.id, day, { userId: f.w.userId, now });

      expect(await run(`${Y}-02-28`)).toMatchObject({ outcome: 'posted', dueDay: `${Y}-02-28` });
      expect(await run(`${Y}-03-31`)).toMatchObject({ outcome: 'already_ran', journal: { sourceKey: `RECURRING:${t.id}:${Y}-04-01` } });
      expect((await posted(f.tx, t.id)).map(([key]) => key)).toEqual([`${Y}-01-31`, `${Y}-02-28`, `${Y}-04-01`]);
    });
  });

  // The oldest journals: no key, and no source type either where the backfill was not sure.
  for (const sourceType of ['RECURRING', null] as const) {
    it(`an old journal without a key (source type ${sourceType}) is a doubt, also after the narration was edited`, async () => {
      await inWorld([], async (f) => {
        const t = await template(f, { nextRunDate: utc(`${Y}-04-30`) });
        const today = `${Y}-04-05`;
        const mar = `${Y}-03-31`;
        const { journal } = await executeJournalTemplateInTx(f.tx, t, { userId: f.w.userId, dueDay: mar, now: cronAt(today) });
        await f.tx.journalEntry.update({ where: { id: journal.id }, data: { sourceKey: null, sourceType } });
        const refused = async () => {
          const r = await execute(f, t.id, today, mar);
          expect(r).toMatchObject({ status: 409, body: { code: 'RECURRING_OCCURRENCE_DOUBTFUL' } });
          expect(r.body.error).toContain(`${journal.entryNumber} (${mar})`);
        };
        await refused();
        const data = t.templateData as { narration: string; items: Prisma.InputJsonObject[] };
        await f.tx.recurringTemplate.update({ where: { id: t.id }, data: { name: 'IT-RCU Sewa baru', templateData: { ...data, narration: 'Sewa gudang baru' } } });
        await refused(); // recognised by its accounts
        expect(await posted(f.tx, t.id)).toEqual([]);

        // A journal that shares only the cash account says nothing about this template.
        await f.tx.journalItem.updateMany({ where: { journalEntryId: journal.id, accountId: f.w.accounts.expense.id }, data: { accountId: f.w.accounts.revenue.id } });
        expect((await execute(f, t.id, today, mar)).body).toMatchObject({ success: true });
      });
    });
  }

  it("another template's old journal with the same narration can be overruled, and every doubt is named", async () => {
    await inWorld([], async (f) => {
      const t = await template(f, { nextRunDate: utc(`${Y}-04-30`) });
      const other = await template(f, { name: 'IT-RCU Gudang B', dayOfMonth: 5, nextRunDate: utc(`${Y}-05-05`) });
      const today = `${Y}-04-10`;
      const feb = `${Y}-02-28`;
      const old = [];
      for (const dueDay of [`${Y}-02-05`, `${Y}-03-05`]) {
        const { journal } = await executeJournalTemplateInTx(f.tx, other, { userId: f.w.userId, dueDay, now: cronAt(today) });
        await f.tx.journalEntry.update({ where: { id: journal.id }, data: { sourceKey: null } });
        old.push(`${journal.entryNumber} (${dueDay})`);
      }
      const refused = await execute(f, t.id, today, feb);
      expect(refused).toMatchObject({ status: 409, body: { code: 'RECURRING_OCCURRENCE_DOUBTFUL' } });
      expect(refused.body.error).toContain(`Jurnal ${old[1]}, ${old[0]} berjarak`);
      const run = await runOccurrence(t.id, feb, { userId: f.w.userId, now: cronAt(today), confirmDoubtful: true });
      expect(run).toMatchObject({ outcome: 'posted', dueDay: feb });
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(feb));
    });
  });

  it('posts a cancelled due day again after the template moved to another anchor day', async () => {
    await inWorld([], async (f) => {
      const t = await template(f);
      const today = `${Y}-04-05`;
      const mar = `${Y}-03-31`;
      await runDueTemplates(f.w.userId, cronAt(today));
      await f.tx.recurringTemplate.update({ where: { id: t.id }, data: { dayOfMonth: 15, nextRunDate: utc(`${Y}-04-15`) } });
      expect((await execute(f, t.id, today, mar)).body).toMatchObject({ success: false, code: 'RECURRING_ALREADY_RAN' });

      expect(await voidJournalInTx(f.tx, (await journals(f.tx, t.id))[2])).toBe(true);
      const again = await execute(f, t.id, today, mar);
      expect(again.body, JSON.stringify(again.body)).toMatchObject({ success: true, result: { sourceKey: `RECURRING:${t.id}:${mar}` } });
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(`${Y}-01-31`, `${Y}-02-28`, mar));
      expect((await execute(f, t.id, today, `${Y}-03-30`)).body.code).toBe('RECURRING_OCCURRENCE_INVALID'); // never had a journal

      // March booked under the new anchor instead: the 31st again would double it.
      expect(await voidJournalInTx(f.tx, (await journals(f.tx, t.id))[2])).toBe(true);
      expect((await execute(f, t.id, today, `${Y}-03-15`)).body.code).toBe('RECURRING_OCCURRENCE_DOUBTFUL'); // 28 February is 15 days away
      expect((await runOccurrence(t.id, `${Y}-03-15`, { userId: f.w.userId, now: cronAt(today), confirmDoubtful: true })).outcome).toBe('posted');
      expect((await execute(f, t.id, today, mar)).body.code).toBe('RECURRING_OCCURRENCE_DOUBTFUL');
      await assertReportsAgree(f.tx, { day: mar, fyStart: f.w.fy.startDay });
    });
  });

  it('a due day less than a period after another journal needs a confirmation', async () => {
    await inWorld([], async (f) => {
      const t = await template(f, { nextRunDate: utc(`${Y}-03-31`) });
      const today = `${Y}-03-05`;
      const feb = `${Y}-02-28`;
      // Before E8-R6: February run early, on the 25th.
      const early = await executeJournalTemplateInTx(f.tx, t, { userId: f.w.userId, dueDay: `${Y}-02-25`, now: cronAt(today) });
      const refused = await execute(f, t.id, today, feb);
      expect(refused).toMatchObject({ status: 409, body: { code: 'RECURRING_OCCURRENCE_DOUBTFUL' } });
      expect(refused.body.error).toContain(`${early.journal.entryNumber} (${Y}-02-25)`);
      await f.tx.journalEntry.update({ where: { id: early.journal.id }, data: { sourceKey: null } });
      expect((await execute(f, t.id, today, feb)).body.code).toBe('RECURRING_OCCURRENCE_DOUBTFUL');
      expect(await posted(f.tx, t.id)).toEqual([]);

      const confirmed = await routeAt(today, 'post', '/:id/execute', { userId: f.w.userId, params: { id: t.id }, body: { occurrenceDate: feb, confirmDoubtful: true } });
      expect(confirmed.body, JSON.stringify(confirmed.body)).toMatchObject({ success: true });
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(feb));
      expect((await reload(f.tx, t.id)).lastError).toBeNull();
    });
  });
});

d('end date and reactivation', () => {
  it('stops after the last due day within the end date; switching back on needs a new date', async () => {
    await inWorld([], async (f) => {
      const t = await template(f, { endDate: utc(`${Y}-03-30`) });
      const today = `${Y}-04-05`;
      expect((await runDueTemplates(f.w.userId, cronAt(today)))[0]).toMatchObject({ outcome: 'posted', posted: 2 });
      expect(await posted(f.tx, t.id)).toEqual(onOwnDay(`${Y}-01-31`, `${Y}-02-28`));
      expect(await reload(f.tx, t.id)).toMatchObject({ isActive: false, nextRunDate: utc(`${Y}-03-31`) });

      const call = (method: 'post' | 'put', path: string, body: unknown) => routeAt(today, method, path, { userId: f.w.userId, params: { id: t.id }, body });
      expect((await call('post', '/:id/execute', undefined)).body.code).toBe('RECURRING_ENDED');
      expect((await call('put', '/:id', { isActive: true })).body.code).toBe('RECURRING_DATE_PAST');
      expect((await call('put', '/:id', { isActive: true, nextRunDate: `${Y}-03-31` })).body.code).toBe('RECURRING_DATE_PAST');
      expect((await call('put', '/:id', { isActive: true, nextRunDate: `${Y}-04-30` })).body.code).toBe('RECURRING_END_BEFORE_NEXT');
      const on = await call('put', '/:id', { isActive: true, nextRunDate: `${Y}-04-30`, endDate: null });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
      expect(await reload(f.tx, t.id)).toMatchObject({ isActive: true, nextRunDate: utc(`${Y}-04-30`), endDate: null });
      expect(await posted(f.tx, t.id)).toHaveLength(2);
    });
  });
});
