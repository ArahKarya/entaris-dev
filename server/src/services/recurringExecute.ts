// Runs recurring templates (E2-R3, E7-R5, plan PR-4.5a). The one execution path: the manual run
// (POST /recurring/:id/execute), the due run (POST /recurring/run-due) and the daily scheduler
// (services/recurringRunner.ts) all come here, and a journal template posts through postJournal:
// the one line validator, the fiscal year of the due day, TEMPLATE_RULE (no control or tax
// account) and the party rule 'strict' (a template carries no party, owner decision #3).
// A run that fails posts nothing, keeps the schedule where it was, stores the reason on the
// template (lastError) and notifies Admin and Accountant once per template per business day, so a
// failing template is never a silent stop. The next successful run clears the reason.
// Schedule (E8-R6, plan step 10 §2.6): the due day is the WIB business day of nextRunDate, due when it
// is today or earlier. The journal is dated on the due day, whatever day the run happens, and the
// schedule moves one period on from the due day (services/recurringSchedule.ts), so a late run neither
// skips nor shifts a period. One due day per template per run: a template that is behind catches up
// one due day at a time.
// A due day is posted at most once: its sourceKey is held by one active journal (checked under the
// template lock, and by the partial unique index journal_entries_recurring_source_key_key).
// Cancelling that journal frees its due day again.

import { JournalSourceType, type Prisma, type RecurringTemplate } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { BusinessError } from '../utils/errors';
import { businessDayOf, businessDayRange, businessToday } from '../utils/businessDate';
import { JournalTemplateDataSchema } from '../utils/schemas';
import { RECURRING_TYPE_MISMATCH, RECURRING_TYPE_UNSUPPORTED } from '../utils/recurringRules';
import { TEMPLATE_RULE } from './ledger/accountGuard';
import { recurringKeyPrefix, sourceKeys } from './ledger/journalSource';
import { postJournal, type PostedJournal } from './ledger/postJournal';
import { notifyUsers } from './notificationService';
import { nextOccurrence } from './recurringSchedule';

type Tx = Prisma.TransactionClient;

/** Notification type of a failed template run (client label: shell notifications.types). */
export const RECURRING_FAILED_NOTIFICATION = 'recurring_failed';

const FALLBACK_ERROR = 'Gagal mengeksekusi template.';

export interface ExecuteTemplateOptions {
  userId: string;
  /** The due day being posted (YYYY-MM-DD): the journal's date and the day in its sourceKey. */
  dueDay: string;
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
): Promise<PostedJournal> {
  if (template.templateType !== 'journal') {
    throw new BusinessError(`Eksekusi otomatis untuk tipe ${template.templateType} belum didukung. Gunakan tipe journal.`, RECURRING_TYPE_UNSUPPORTED);
  }
  const parsed = JournalTemplateDataSchema.safeParse(template.templateData);
  if (!parsed.success) {
    throw new BusinessError(`Data template tidak sesuai dengan tipe ${template.templateType}: ${parsed.error.issues[0].message}`, RECURRING_TYPE_MISMATCH);
  }
  const data = parsed.data;
  return postJournal(tx, {
    date: new Date(`${opts.dueDay}T00:00:00.000Z`),
    narration: data.narration,
    lines: data.items.map((item) => ({
      accountId: item.accountId,
      debit: item.debit,
      credit: item.credit,
      partyId: item.partyId ?? null,
      description: item.description || data.narration,
    })),
    sourceType: 'RECURRING',
    sourceKey: sourceKeys.recurring(template.id, opts.dueDay),
    createdBy: opts.userId,
    accountRule: TEMPLATE_RULE,
    partyRule: 'strict',
    partyEffect: 'none',
  });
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

export type TemplateRun =
  | { outcome: 'posted'; journal: PostedJournal['journal'] }
  /** A manual run whose due day already has an active journal of this template: nothing posted. */
  | { outcome: 'already_ran'; journal: PostedJournal['journal']; dueDay: string }
  | { outcome: 'failed'; code: string | null; message: string; error: unknown }
  /** Nothing posted or recorded; `dueDay` is the template's next due day. */
  | { outcome: 'not_due'; dueDay: string }
  | { outcome: 'not_found' };

export interface RunTemplateOptions {
  userId: string;
  now?: Date;
  /** Due run: post only while the template is still active once its row is locked. */
  onlyIfDue?: boolean;
}

/**
 * Runs the current due day of one template in its own transaction: the template row is locked first,
 * so a manual run and the due run never post from the same stale row, then the journal is posted on
 * the due day and the schedule moves one period on from it. A template that is not due yet posts
 * nothing (not_due), also on a manual run. A due day that already has an active journal posts
 * nothing: a manual run returns already_ran and moves nothing; the due run returns not_due and moves
 * the schedule one period on. A failure is recorded (recordTemplateFailure) and returned, never thrown.
 */
export async function runRecurringTemplate(templateId: string, opts: RunTemplateOptions): Promise<TemplateRun> {
  const now = opts.now ?? new Date();
  try {
    return await prisma.$transaction(async (tx: Tx): Promise<TemplateRun> => {
      await tx.$queryRaw`SELECT id FROM recurring_templates WHERE id = ${templateId} FOR UPDATE`;
      const template = await tx.recurringTemplate.findUnique({ where: { id: templateId } });
      if (!template) return { outcome: 'not_found' };
      const dueDay = businessDayOf(template.nextRunDate);
      if (opts.onlyIfDue && !template.isActive) return { outcome: 'not_due', dueDay };
      // A type without automatic execution fails on its type below, whatever its schedule.
      if (dueDay > businessToday(now) && template.templateType === 'journal') return { outcome: 'not_due', dueDay };

      const nextDay = nextOccurrence(template.frequency, dueDay, template.dayOfMonth);
      const nextRunDate = new Date(`${nextDay}T00:00:00.000Z`);
      // Read under the template lock, so two runs of the same template cannot both miss it.
      const ran = await tx.journalEntry.findFirst({
        where: { sourceKey: sourceKeys.recurring(template.id, dueDay), status: { not: 'Cancelled' } },
        include: { items: true },
      });
      if (ran && !opts.onlyIfDue) return { outcome: 'already_ran', journal: ran, dueDay };
      if (ran) {
        // The schedule was edited back to a due day that is posted: step over it. No failure, no notice.
        await tx.recurringTemplate.update({ where: { id: template.id }, data: { nextRunDate } });
        return { outcome: 'not_due', dueDay: nextDay };
      }

      const { journal } = await executeJournalTemplateInTx(tx, template, { userId: opts.userId, dueDay });
      await tx.recurringTemplate.update({
        where: { id: template.id },
        data: { lastRunDate: now, nextRunDate, lastError: null, lastErrorAt: null },
      });
      return { outcome: 'posted', journal };
    }, { timeout: 15000 });
  } catch (error) {
    const failure = describeFailure(error);
    await recordTemplateFailure(templateId, failure.message, now, error);
    return { outcome: 'failed', ...failure, error };
  }
}

/** A BusinessError keeps its message and code; anything else is logged and stored as the generic message. */
function describeFailure(error: unknown): { code: string | null; message: string } {
  if (error instanceof BusinessError) return { code: error.code ?? null, message: error.message };
  return { code: null, message: FALLBACK_ERROR };
}

/**
 * Stores the reason on the template and notifies Admin and Accountant, at most once per template
 * per business day. Never throws: the run already failed, and its caller reports that.
 */
async function recordTemplateFailure(templateId: string, message: string, now: Date, error: unknown): Promise<void> {
  if (error instanceof BusinessError) logger.warn({ templateId, code: error.code, message }, 'Recurring template not posted');
  else logger.error({ err: error, templateId }, 'Recurring template execution failed');
  try {
    const template = await prisma.recurringTemplate.update({
      where: { id: templateId },
      data: { lastError: message, lastErrorAt: now },
      select: { id: true, name: true },
    });
    const today = businessToday(now);
    // Keyed on the run's business day in the metadata, not on createdAt, so the day is the run's own.
    const already = await prisma.notification.count({
      where: {
        type: RECURRING_FAILED_NOTIFICATION,
        AND: [{ metadata: { path: ['templateId'], equals: template.id } }, { metadata: { path: ['day'], equals: today } }],
      },
    });
    if (already > 0) return;
    const users = await prisma.user.findMany({
      where: { isActive: true, role: { in: ['Admin', 'Accountant'] } },
      select: { id: true },
    });
    await notifyUsers(prisma, {
      userIds: users.map((u) => u.id),
      type: RECURRING_FAILED_NOTIFICATION,
      title: 'Transaksi Berulang Gagal',
      message: `Template "${template.name}" tidak diposting: ${message} Jadwalnya tidak maju sampai template diperbaiki.`,
      metadata: { templateId: template.id, day: today, link: '/recurring' },
    });
  } catch (err) {
    // A template that no longer exists (or a failing write) leaves nothing to record.
    logger.error({ err, templateId }, 'Recording a recurring template failure failed');
  }
}

export interface DueRunResult {
  templateId: string;
  name: string;
  outcome: 'posted' | 'failed' | 'skipped';
  code?: string | null;
  error?: string;
}

/**
 * Runs every active template whose due day is the business day of `now` or earlier, one due day each
 * and each in its own transaction, so one failure does not stop the others. Only journal templates
 * run; other types are skipped (reported, not recorded as a failure, since they have no automatic
 * execution at all).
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
        code: RECURRING_TYPE_UNSUPPORTED,
        error: `Eksekusi otomatis untuk tipe ${template.templateType} belum didukung. Gunakan tipe journal.`,
      });
      continue;
    }
    const run = await runRecurringTemplate(template.id, { userId, now, onlyIfDue: true });
    if (run.outcome === 'posted') results.push({ ...base, outcome: 'posted' });
    else if (run.outcome === 'failed') results.push({ ...base, outcome: 'failed', code: run.code, error: run.message });
    // not_due / not_found: run or changed by someone else after the list was read.
  }
  return results;
}
