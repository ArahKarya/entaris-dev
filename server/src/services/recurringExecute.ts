// Runs recurring templates (E2-R3, E7-R5, plan PR-4.5a). The one execution path: the manual run
// (POST /recurring/:id/execute), the due run (POST /recurring/run-due), the confirmed catch-up
// (services/recurringCatchUp.ts) and the daily scheduler (services/recurringRunner.ts) all come here,
// and a journal template posts through postJournal: the one line validator, TEMPLATE_RULE (no control
// or tax account) and the party rule 'strict' (a template carries no party, owner decision #3).
// A run that fails posts nothing, keeps the schedule where it was, stores the reason on the
// template (lastError) and notifies Admin and Accountant once per template per business day, so a
// failing template is never a silent stop. The next successful run clears the reason.
// Schedule (E8-R6, plan step 10 §2.6): the due day is the WIB business day of nextRunDate, due when it
// is today or earlier. The schedule moves one period on from the due day
// (services/recurringSchedule.ts), so a late run neither skips nor shifts a period, and past the
// template's end date it switches the template off.
// Catch-up: every due day is its own transaction, oldest first, and the first failure stops the
// template, so no later period is posted before an earlier one. The due run posts all waiting due days
// up to a limit per frequency (catchUpLimit); more stop with RECURRING_BACKLOG until Finance confirms.
// Date: the due day, or the first day of the open period when the due day is locked or closed
// (services/ledger/postingDay.ts); the narration then names the due day and Finance is notified.
// A due day is posted at most once: its sourceKey, always on the due day, is held by one active journal
// (checked under the template lock, and by the partial unique index
// journal_entries_recurring_source_key_key). Cancelling that journal frees its due day again
// (runOccurrence posts it once the schedule has moved on).

import { JournalSourceType, type Prisma, type RecurringTemplate } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { BusinessError } from '../utils/errors';
import { addDays, businessDayOf, businessDayRange, businessToday } from '../utils/businessDate';
import { JournalTemplateDataSchema } from '../utils/schemas';
import {
  RECURRING_BACKLOG, RECURRING_OCCURRENCE_DOUBTFUL, RECURRING_OCCURRENCE_INVALID, RECURRING_TYPE_MISMATCH, RECURRING_TYPE_UNSUPPORTED,
} from '../utils/recurringRules';
import { TEMPLATE_RULE } from './ledger/accountGuard';
import { recurringKeyPrefix, recurringNarrations, sourceKeys } from './ledger/journalSource';
import { postJournal, type PostedJournal } from './ledger/postJournal';
import { movedNarration, postingDayFor, type PostingDay } from './ledger/postingDay';
import { notifyMovedJournals, recordTemplateFailure, type PostedDueDay } from './recurringNotices';
import { catchUpLimit, dueDaysThrough, isOccurrence, nextOccurrence, onePeriodBefore, scheduleOf, type DueSchedule } from './recurringSchedule';

type Tx = Prisma.TransactionClient;

const FALLBACK_ERROR = 'Gagal mengeksekusi template.';

const utcMidnight = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

export interface ExecuteTemplateOptions {
  userId: string;
  /** The due day being posted (YYYY-MM-DD): the day in the sourceKey, and the journal's date while its period is open. */
  dueDay: string;
  now: Date;
}

/**
 * Posts one due day of a journal template in the caller's transaction. The stored data is checked
 * again (it may predate the save-time rules): its shape, then everything postJournal checks.
 * Throws BusinessError with the rule's code; nothing is written then.
 */
export async function executeJournalTemplateInTx(
  tx: Tx,
  template: Pick<RecurringTemplate, 'id' | 'templateType' | 'templateData'>,
  opts: ExecuteTemplateOptions,
): Promise<{ journal: PostedJournal['journal']; posting: PostingDay }> {
  if (template.templateType !== 'journal') {
    throw new BusinessError(`Eksekusi otomatis untuk tipe ${template.templateType} belum didukung. Gunakan tipe journal.`, RECURRING_TYPE_UNSUPPORTED);
  }
  const parsed = JournalTemplateDataSchema.safeParse(template.templateData);
  if (!parsed.success) {
    throw new BusinessError(`Data template tidak sesuai dengan tipe ${template.templateType}: ${parsed.error.issues[0].message}`, RECURRING_TYPE_MISMATCH);
  }
  const data = parsed.data;
  const posting = await postingDayFor(tx, opts.dueDay, { now: opts.now });
  const narration = movedNarration(data.narration, posting);
  const { journal } = await postJournal(tx, {
    date: utcMidnight(posting.day),
    narration,
    lines: data.items.map((item) => ({
      accountId: item.accountId,
      debit: item.debit,
      credit: item.credit,
      partyId: item.partyId ?? null,
      description: item.description || narration,
    })),
    sourceType: 'RECURRING',
    sourceKey: sourceKeys.recurring(template.id, opts.dueDay),
    createdBy: opts.userId,
    accountRule: TEMPLATE_RULE,
    partyRule: 'strict',
    partyEffect: 'none',
  });
  return { journal, posting };
}

/**
 * The latest due day (YYYY-MM-DD) of the template that has an active journal, or null. Cancelled
 * journals do not count: their due day is free again. Journals from before E8-R6 carry their run day.
 */
export async function lastPostedDueDay(tx: Tx, templateId: string): Promise<string | null> {
  const prefix = recurringKeyPrefix(templateId);
  const last = await tx.journalEntry.findFirst({
    where: { sourceType: JournalSourceType.RECURRING, sourceKey: { startsWith: prefix }, status: { not: 'Cancelled' } },
    orderBy: { sourceKey: 'desc' },
    select: { sourceKey: true },
  });
  return last?.sourceKey?.slice(prefix.length) ?? null;
}

/** Active RECURRING journals of the template keyed from `fromDay` on (up to `beforeDay`, not included). */
const keyedJournals = (templateId: string, fromDay: string, beforeDay?: string): Prisma.JournalEntryWhereInput => ({
  sourceType: JournalSourceType.RECURRING,
  status: { not: 'Cancelled' },
  sourceKey: {
    startsWith: recurringKeyPrefix(templateId),
    gte: sourceKeys.recurring(templateId, fromDay),
    ...(beforeDay !== undefined && { lt: sourceKeys.recurring(templateId, beforeDay) }),
  },
});

/** Due days up to `until` that have no active journal yet, oldest first. */
export async function pendingDueDays(tx: Tx, templateId: string, schedule: DueSchedule, until: string): Promise<string[]> {
  const days = dueDaysThrough(schedule, until);
  if (days.length === 0) return [];
  const rows = await tx.journalEntry.findMany({ where: keyedJournals(templateId, days[0]), select: { sourceKey: true } });
  const posted = new Set(rows.map((r) => r.sourceKey));
  return days.filter((day) => !posted.has(sourceKeys.recurring(templateId, day)));
}

/**
 * Per template id, the past due days whose journal was cancelled and not posted again, newest first:
 * the days runOccurrence accepts because they once had their own journal. A template without any is absent.
 */
export async function cancelledDueDays(tx: Tx, templates: readonly RecurringTemplate[]): Promise<Map<string, string[]>> {
  const cancelled = await tx.journalEntry.findMany({
    where: { sourceType: JournalSourceType.RECURRING, status: 'Cancelled', sourceKey: { not: null } },
    distinct: ['sourceKey'],
    orderBy: { sourceKey: 'desc' },
    select: { sourceKey: true },
  });
  const keys = cancelled.flatMap((j) => (j.sourceKey ? [j.sourceKey] : []));
  if (keys.length === 0) return new Map();
  const active = await tx.journalEntry.findMany({
    where: { sourceType: JournalSourceType.RECURRING, status: { not: 'Cancelled' }, sourceKey: { in: keys } },
    select: { sourceKey: true },
  });
  const posted = new Set(active.map((j) => j.sourceKey));
  const free = keys.filter((key) => !posted.has(key));
  return new Map(templates.flatMap((template): [string, string[]][] => {
    const { nextDay, endDay } = scheduleOf(template);
    const prefix = recurringKeyPrefix(template.id);
    const days = free.filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length))
      .filter((day) => day < nextDay && (endDay === null || day <= endDay));
    return days.length > 0 ? [[template.id, days]] : [];
  }));
}

export type TemplateRun =
  | ({ outcome: 'posted' } & PostedDueDay)
  /** The due day already has an active journal of this template: nothing posted. The due run steps over it. */
  | { outcome: 'already_ran'; journal: PostedJournal['journal']; dueDay: string }
  | { outcome: 'failed'; code: string | null; message: string; error: unknown; dueDay: string | null }
  /** Nothing posted or recorded; `dueDay` is the template's next due day. */
  | { outcome: 'not_due'; dueDay: string }
  /** Nothing posted or recorded: the next due day is after the template's end date. */
  | { outcome: 'ended'; endDay: string }
  | { outcome: 'not_found' };

export interface RunTemplateOptions {
  userId: string;
  now?: Date;
}

interface RunOnceOptions {
  userId: string;
  now: Date;
  /**
   * Due run: only while the template is still active once its row is locked, stepping over due days
   * that already have a journal. Without `confirmedUntil` at most catchUpLimit due days may wait.
   */
  due?: { confirmedUntil?: string };
}

/** Locks the template row, so a manual run, the due run and a catch-up never post from the same stale row. */
async function lockTemplate(tx: Tx, templateId: string): Promise<RecurringTemplate | null> {
  await tx.$queryRaw`SELECT id FROM recurring_templates WHERE id = ${templateId} FOR UPDATE`;
  return tx.recurringTemplate.findUnique({ where: { id: templateId } });
}

async function assertWithinCatchUpLimit(tx: Tx, templateId: string, schedule: DueSchedule, today: string): Promise<void> {
  const pending = await pendingDueDays(tx, templateId, schedule, today);
  const limit = catchUpLimit(schedule.frequency);
  if (pending.length <= limit) return;
  throw new BusinessError(
    `${pending.length} jatuh tempo belum diposting (${pending[0]} s.d. ${pending[pending.length - 1]}), lebih dari batas susulan otomatis (${limit}). Tinjau lalu konfirmasi lewat Susulkan di halaman Transaksi Berulang.`,
    RECURRING_BACKLOG,
  );
}

/**
 * Posts the current due day of one template in its own transaction and moves the schedule one period
 * on from it; past the end date the template is switched off. A failure is recorded
 * (recordTemplateFailure) and returned, never thrown.
 */
async function runOnce(templateId: string, opts: RunOnceOptions): Promise<TemplateRun> {
  const { userId, now, due } = opts;
  const today = businessToday(now);
  let current: string | null = null;
  try {
    return await prisma.$transaction(async (tx: Tx): Promise<TemplateRun> => {
      const template = await lockTemplate(tx, templateId);
      if (!template) return { outcome: 'not_found' };
      const schedule = scheduleOf(template);
      const { nextDay: dueDay, endDay } = schedule;
      current = dueDay;
      if (due && !template.isActive) return { outcome: 'not_due', dueDay };
      // A type without automatic execution fails on its type below, whatever its schedule.
      if (template.templateType === 'journal') {
        if (endDay !== null && dueDay > endDay) return { outcome: 'ended', endDay };
        if (dueDay > (due?.confirmedUntil ?? today)) return { outcome: 'not_due', dueDay };
      }
      if (due && due.confirmedUntil === undefined) await assertWithinCatchUpLimit(tx, templateId, schedule, today);

      const following = nextOccurrence(template.frequency, dueDay, template.dayOfMonth);
      const advance = { nextRunDate: utcMidnight(following), ...(endDay !== null && following > endDay && { isActive: false }) };
      // Read under the template lock, so two runs of the same template cannot both miss it.
      const ran = await tx.journalEntry.findFirst({
        where: { sourceKey: sourceKeys.recurring(templateId, dueDay), status: { not: 'Cancelled' } },
        include: { items: true },
      });
      if (ran) {
        // A due run steps over it (the schedule was edited back to a posted due day); a manual run moves nothing.
        if (due) await tx.recurringTemplate.update({ where: { id: templateId }, data: advance });
        return { outcome: 'already_ran', journal: ran, dueDay };
      }

      const { journal, posting } = await executeJournalTemplateInTx(tx, template, { userId, dueDay, now });
      await tx.recurringTemplate.update({
        where: { id: templateId },
        data: { ...advance, lastRunDate: now, lastError: null, lastErrorAt: null },
      });
      return { outcome: 'posted', journal, posting, dueDay };
    }, { timeout: 15000 });
  } catch (error) {
    const failure = describeFailure(error);
    await recordTemplateFailure(templateId, failure.message, now, error);
    return { outcome: 'failed', ...failure, error, dueDay: current };
  }
}

/** A BusinessError keeps its message and code; anything else is logged and stored as the generic message. */
function describeFailure(error: unknown): { code: string | null; message: string } {
  if (error instanceof BusinessError) return { code: error.code ?? null, message: error.message };
  return { code: null, message: FALLBACK_ERROR };
}

/**
 * Manual run: the current due day of one template, whatever is waiting behind it. A template that is
 * not due yet, has ended, or whose due day already has an active journal posts and moves nothing.
 */
export async function runRecurringTemplate(templateId: string, opts: RunTemplateOptions): Promise<TemplateRun> {
  const run = await runOnce(templateId, { userId: opts.userId, now: opts.now ?? new Date() });
  if (run.outcome === 'posted') await notifyMovedJournals(templateId, [run]);
  return run;
}

/**
 * Active journals dated from `fromDay` up to `beforeDay` (not included) that may be the template's own
 * but carry no key: the oldest ones, also without a source type when the backfill was not sure of it.
 * Matched on the template's narration or name, or, since those can be edited, on having a line on every
 * account of the template. Another template may match too, so a match is a doubt, never proof.
 */
function unkeyedLookalikes(template: RecurringTemplate, fromDay: string, beforeDay: string): Prisma.JournalEntryWhereInput {
  const parsed = JournalTemplateDataSchema.safeParse(template.templateData);
  const accountIds = parsed.success ? [...new Set(parsed.data.items.map((item) => item.accountId))] : [];
  return {
    status: { not: 'Cancelled' },
    sourceKey: null,
    date: { gte: businessDayRange(fromDay).gte, lt: businessDayRange(beforeDay).gte },
    AND: [
      { OR: [{ sourceType: JournalSourceType.RECURRING }, { sourceType: null }] },
      {
        OR: [
          { narration: { in: [...recurringNarrations([template])] } },
          ...(accountIds.length > 0 ? [{ AND: accountIds.map((accountId) => ({ items: { some: { accountId } } })) }] : []),
        ],
      },
    ],
  };
}

/** Most journals RECURRING_OCCURRENCE_DOUBTFUL names; the rest are counted. */
const MAX_NAMED_JOURNALS = 5;

/**
 * Throws RECURRING_OCCURRENCE_DOUBTFUL, naming the journals, when active ones that are or may be the
 * template's own lie less than one period away from `day`.
 */
async function assertNoNearbyJournal(tx: Tx, template: RecurringTemplate, day: string, following: string): Promise<void> {
  const fromDay = addDays(onePeriodBefore(template.frequency, day), 1);
  const near = await tx.journalEntry.findMany({
    where: { OR: [keyedJournals(template.id, fromDay, following), unkeyedLookalikes(template, fromDay, following)] },
    orderBy: [{ date: 'desc' }, { entryNumber: 'desc' }],
    select: { entryNumber: true, sourceKey: true, date: true },
  });
  if (near.length === 0) return;
  const prefix = recurringKeyPrefix(template.id);
  const named = near.slice(0, MAX_NAMED_JOURNALS).map((j) => `${j.entryNumber} (${j.sourceKey?.slice(prefix.length) ?? businessDayOf(j.date)})`);
  const rest = near.length - named.length;
  throw new BusinessError(
    `Jurnal ${named.join(', ')}${rest > 0 ? `, +${rest}` : ''} berjarak kurang dari satu periode dari jatuh tempo ${day} dan mungkin sudah mencatat periode itu. Periksa jurnalnya; bila belum tercatat, jalankan lagi dengan konfirmasi.`,
    RECURRING_OCCURRENCE_DOUBTFUL,
    409,
  );
}

export interface RunOccurrenceOptions extends RunTemplateOptions {
  /** The caller checked the journals RECURRING_OCCURRENCE_DOUBTFUL named: none covers this due day. */
  confirmDoubtful?: boolean;
}

/**
 * Posts one past due day again: its journal was cancelled, or the schedule once jumped over it (short
 * months before E8-R6). The day must lie before the next due day and not before the template existed,
 * and be either a due day of the schedule as it is now, or one that once had its own journal (posted
 * under an earlier frequency or anchor day).
 * Nothing posts when the day has an active journal. Journals from before E8-R6 are keyed by their run
 * day, so for a day that never had its own journal one keyed later, before the next due day, counts too.
 * Any other journal less than one period away (an early or late run, a re-anchored schedule, an old one
 * without a key that looks like this template's) may or may not cover the day:
 * RECURRING_OCCURRENCE_DOUBTFUL until the caller confirms.
 * The schedule, isActive and lastError stay as they are; a failure is returned, not recorded, since the
 * caller sees it.
 */
export async function runOccurrence(templateId: string, day: string, opts: RunOccurrenceOptions): Promise<TemplateRun> {
  const now = opts.now ?? new Date();
  let run: TemplateRun;
  try {
    run = await prisma.$transaction(async (tx: Tx): Promise<TemplateRun> => {
      const template = await lockTemplate(tx, templateId);
      if (!template) return { outcome: 'not_found' };
      const schedule = scheduleOf(template);
      const hadJournal = await tx.journalEntry.count({
        where: { sourceType: JournalSourceType.RECURRING, sourceKey: sourceKeys.recurring(templateId, day) },
      }) > 0;
      if (day >= schedule.nextDay || !(hadJournal || isOccurrence(schedule, day)) || (schedule.endDay !== null && day > schedule.endDay)
        || day < await firstPossibleDay(tx, template)) {
        throw new BusinessError(`${day} bukan jatuh tempo template ini yang sudah terlewati (jatuh tempo berikutnya ${schedule.nextDay}).`, RECURRING_OCCURRENCE_INVALID);
      }
      const following = nextOccurrence(schedule.frequency, day, schedule.anchorDay);
      const ran = await tx.journalEntry.findFirst({
        where: keyedJournals(templateId, day, hadJournal ? addDays(day, 1) : following),
        include: { items: true },
      });
      if (ran) return { outcome: 'already_ran', journal: ran, dueDay: day };
      if (!opts.confirmDoubtful) await assertNoNearbyJournal(tx, template, day, following);
      const { journal, posting } = await executeJournalTemplateInTx(tx, template, { userId: opts.userId, dueDay: day, now });
      await tx.recurringTemplate.update({ where: { id: templateId }, data: { lastRunDate: now } });
      return { outcome: 'posted', journal, posting, dueDay: day };
    }, { timeout: 15000 });
  } catch (error) {
    return { outcome: 'failed', ...describeFailure(error), error, dueDay: day };
  }
  if (run.outcome === 'posted') await notifyMovedJournals(templateId, [run]);
  return run;
}

/** No due day lies before the template was made, or before its first journal when that is earlier. */
async function firstPossibleDay(tx: Tx, template: Pick<RecurringTemplate, 'id' | 'createdAt'>): Promise<string> {
  const created = businessDayOf(template.createdAt);
  const prefix = recurringKeyPrefix(template.id);
  const first = await tx.journalEntry.findFirst({
    where: { sourceType: JournalSourceType.RECURRING, sourceKey: { startsWith: prefix } },
    orderBy: { sourceKey: 'asc' },
    select: { sourceKey: true },
  });
  const firstKeyed = first?.sourceKey?.slice(prefix.length) ?? created;
  return firstKeyed < created ? firstKeyed : created;
}

export interface DueDaysRun {
  posted: PostedDueDay[];
  /** The failure that stopped the template, or null. */
  failed: Extract<TemplateRun, { outcome: 'failed' }> | null;
}

/**
 * Posts the waiting due days of one active template, oldest first and each in its own transaction,
 * until none is left, `max` are posted or one fails. `confirmedUntil`: Finance confirmed the due days
 * up to that day, so the automatic limit does not apply. One notice covers all journals that moved.
 */
export async function runWaitingDueDays(
  templateId: string,
  opts: { userId: string; now: Date; confirmedUntil?: string; max?: number },
): Promise<DueDaysRun> {
  const posted: PostedDueDay[] = [];
  let failed: DueDaysRun['failed'] = null;
  while (failed === null && posted.length < (opts.max ?? Infinity)) {
    const run = await runOnce(templateId, { userId: opts.userId, now: opts.now, due: { confirmedUntil: opts.confirmedUntil } });
    if (run.outcome === 'posted') posted.push({ dueDay: run.dueDay, posting: run.posting, journal: run.journal });
    else if (run.outcome === 'failed') failed = run;
    else if (run.outcome !== 'already_ran') break; // nothing left, or switched off meanwhile
  }
  await notifyMovedJournals(templateId, posted);
  return { posted, failed };
}

export interface DueRunResult {
  templateId: string;
  name: string;
  /** 'failed' also when some due days posted before the one that failed; `posted` counts them. */
  outcome: 'posted' | 'failed' | 'skipped';
  /** Journals posted by this run. */
  posted: number;
  code?: string | null;
  error?: string;
}

/**
 * Runs every active template whose due day is the business day of `now` or earlier, up to its
 * automatic catch-up limit (runWaitingDueDays), so one failure does not stop the others. Only journal
 * templates run; other types are skipped (reported, not recorded as a failure, since they have no
 * automatic execution at all).
 */
export async function runDueTemplates(userId: string, now: Date = new Date()): Promise<DueRunResult[]> {
  const due = await prisma.recurringTemplate.findMany({
    where: { isActive: true, nextRunDate: { lt: businessDayRange(businessToday(now)).lt } },
    select: { id: true, name: true, templateType: true },
    orderBy: [{ nextRunDate: 'asc' }, { id: 'asc' }],
  });
  const results: DueRunResult[] = [];
  for (const template of due) {
    const base = { templateId: template.id, name: template.name };
    if (template.templateType !== 'journal') {
      results.push({
        ...base,
        outcome: 'skipped',
        posted: 0,
        code: RECURRING_TYPE_UNSUPPORTED,
        error: `Eksekusi otomatis untuk tipe ${template.templateType} belum didukung. Gunakan tipe journal.`,
      });
      continue;
    }
    const { posted, failed } = await runWaitingDueDays(template.id, { userId, now });
    if (failed) results.push({ ...base, outcome: 'failed', posted: posted.length, code: failed.code, error: failed.message });
    else if (posted.length > 0) results.push({ ...base, outcome: 'posted', posted: posted.length });
    // Nothing posted: run or changed by someone else after the list was read.
  }
  return results;
}
