// Confirmed catch-up of a recurring template (open question #8): when more due days wait than the
// daily run posts by itself (RECURRING_BACKLOG), Finance reviews the list and confirms it on the
// Recurring Transactions screen (POST /recurring/:id/catch-up). The preview writes nothing; the run
// posts through the one execution path, oldest first, and stops at the first failure.

import type { Prisma, RecurringTemplate } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { BusinessError } from '../utils/errors';
import { businessToday } from '../utils/businessDate';
import { RECURRING_DATE_INVALID, RECURRING_INACTIVE, RECURRING_NOT_DUE, RECURRING_TYPE_UNSUPPORTED, requireCalendarDay } from '../utils/recurringRules';
import { postingDayFor } from './ledger/postingDay';
import { pendingDueDays, runWaitingDueDays, type DueDaysRun } from './recurringExecute';
import { scheduleOf } from './recurringSchedule';

type Tx = Prisma.TransactionClient;

/** Due days one request lists and posts, each in its own transaction; the rest take another request. */
export const CATCH_UP_BATCH = 60;

export interface CatchUpRow {
  dueDay: string;
  /** The day the journal would be dated on; null when it cannot be posted (code and error say why). */
  postingDay: string | null;
  moved: boolean;
  code: string | null;
  error: string | null;
}

export interface CatchUpPreview {
  /** Last due day listed: the run confirms the days up to this one. */
  until: string;
  rows: CatchUpRow[];
  /** All waiting due days, also those past the listed batch. */
  total: number;
  truncated: boolean;
}

/** The day itself, or today; a day after today is refused. */
function untilDay(until: string | undefined, now: Date): string {
  const today = businessToday(now);
  if (until === undefined) return today;
  const day = requireCalendarDay(until);
  if (day > today) throw new BusinessError(`Batas susulan ${day} tidak boleh sesudah hari ini (${today}).`, RECURRING_DATE_INVALID);
  return day;
}

/** Null when the template does not exist. Throws when it is switched off or its type has no execution. */
async function readTemplate(tx: Tx, templateId: string): Promise<RecurringTemplate | null> {
  const template = await tx.recurringTemplate.findUnique({ where: { id: templateId } });
  if (!template) return null;
  if (template.templateType !== 'journal') {
    throw new BusinessError(`Eksekusi otomatis untuk tipe ${template.templateType} belum didukung. Gunakan tipe journal.`, RECURRING_TYPE_UNSUPPORTED);
  }
  if (!template.isActive) throw new BusinessError('Template nonaktif; aktifkan dulu sebelum menyusulkan jatuh temponya.', RECURRING_INACTIVE);
  return template;
}

async function previewRow(tx: Tx, dueDay: string, now: Date): Promise<CatchUpRow> {
  try {
    const p = await postingDayFor(tx, dueDay, { now });
    return { dueDay, postingDay: p.day, moved: p.moved, code: null, error: null };
  } catch (error) {
    if (!(error instanceof BusinessError)) throw error;
    return { dueDay, postingDay: null, moved: false, code: error.code ?? null, error: error.message };
  }
}

/** The due days that wait up to `until` (default today) and the day each journal would be dated on. */
export async function previewCatchUp(templateId: string, opts: { until?: string; now?: Date }): Promise<CatchUpPreview | null> {
  const now = opts.now ?? new Date();
  const until = untilDay(opts.until, now);
  return prisma.$transaction(async (tx: Tx) => {
    const template = await readTemplate(tx, templateId);
    if (!template) return null;
    const pending = await pendingDueDays(tx, templateId, scheduleOf(template), until);
    const listed = pending.slice(0, CATCH_UP_BATCH);
    const rows: CatchUpRow[] = [];
    for (const day of listed) rows.push(await previewRow(tx, day, now));
    return { until: listed[listed.length - 1] ?? until, rows, total: pending.length, truncated: pending.length > listed.length };
  }, { timeout: 15000 });
}

export interface CatchUpResult extends DueDaysRun {
  /** Due days up to `until` that still wait: past the batch, or stopped by the failure. */
  remaining: number;
}

/**
 * Posts the waiting due days up to `until`, at most CATCH_UP_BATCH. Null when the template does not
 * exist. Throws RECURRING_NOT_DUE when nothing waits, and the failure itself when nothing posted.
 */
export async function catchUpTemplate(templateId: string, opts: { userId: string; until: string; now?: Date }): Promise<CatchUpResult | null> {
  const now = opts.now ?? new Date();
  const until = untilDay(opts.until, now);
  const waiting = async (): Promise<number | null> => {
    const template = await readTemplate(prisma, templateId);
    return template && (await pendingDueDays(prisma, templateId, scheduleOf(template), until)).length;
  };
  const before = await waiting();
  if (before === null) return null;
  if (before === 0) throw new BusinessError(`Tidak ada jatuh tempo yang menunggu sampai ${until}.`, RECURRING_NOT_DUE);

  const run = await runWaitingDueDays(templateId, { userId: opts.userId, now, confirmedUntil: until, max: CATCH_UP_BATCH });
  if (run.failed && run.posted.length === 0) throw run.failed.error;
  return { ...run, remaining: Math.max(before - run.posted.length, 0) };
}
