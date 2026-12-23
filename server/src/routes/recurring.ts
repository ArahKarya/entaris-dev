import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { AuthRequest, requireCap } from '../middleware/auth';
import { validateBody } from '../utils/validate';
import {
  CatchUpRecurringSchema, CreateRecurringSchema, ExecuteRecurringSchema, SchedulePreviewSchema, UpdateRecurringSchema, parseTemplateData, type RecurringTemplateType,
} from '../utils/schemas';
import {
  assertEndCoversNextRun, checkNextRunDate, requireCalendarDay, validateJournalTemplateData,
  RECURRING_ALREADY_RAN, RECURRING_DATE_PAST, RECURRING_ENDED, RECURRING_NOT_DUE, RECURRING_TYPE_MISMATCH,
} from '../utils/recurringRules';
import { businessDayOf, businessToday } from '../utils/businessDate';
import { assertPostableAccounts, TEMPLATE_RULE } from '../services/ledger/accountGuard';
import { catchUpTemplate, previewCatchUp } from '../services/recurringCatchUp';
import { cancelledDueDays, lastPostedDueDay, runDueTemplates, runOccurrence, runRecurringTemplate } from '../services/recurringExecute';
import { anchorDayToStore, dueDaysThrough, hasSchedule, scheduleOf, upcomingDueDays } from '../services/recurringSchedule';
import { BusinessError, handleRouteError } from '../utils/errors';
import { logger } from '../lib/logger';
import { translateFields } from '../i18n/translateFields';
import { requestLanguage } from '../middleware/responseLanguage';

const router = Router();

type Tx = Prisma.TransactionClient;

/**
 * Save-time validation of a template body (E7-R5): the shape must match the template type; a journal
 * template must balance exactly, carry no party and use only plain posting accounts (no control or
 * tax accounts). Returns the data to store (journal amounts normalized to 2-decimal strings).
 */
async function validatedTemplateData(tx: Tx, templateType: RecurringTemplateType, data: unknown): Promise<Prisma.InputJsonValue> {
  const parsed = parseTemplateData(templateType, data);
  if (!parsed.success) {
    throw new BusinessError(`Data template tidak sesuai dengan tipe ${templateType}: ${parsed.error.issues[0].message}`, RECURRING_TYPE_MISMATCH);
  }
  if (templateType !== 'journal') return parsed.data as Prisma.InputJsonValue;
  const normalized = validateJournalTemplateData(parsed.data as Parameters<typeof validateJournalTemplateData>[0]);
  await assertPostableAccounts(tx, normalized.items.map((i) => i.accountId), TEMPLATE_RULE);
  return normalized as unknown as Prisma.InputJsonValue;
}

function assertNextRunDate(input: Parameters<typeof checkNextRunDate>[0]): Date {
  const check = checkNextRunDate(input);
  if (!check.ok) throw new BusinessError(check.message, check.code);
  return check.date;
}

/** The end date to store: undefined = not sent, null = no end. */
function endDateValue(endDate: string | null | undefined): Date | null | undefined {
  return endDate ? new Date(`${requireCalendarDay(endDate)}T00:00:00.000Z`) : endDate as null | undefined;
}

const dayOrNull = (endDate: Date | null | undefined): string | null => (endDate ? endDate.toISOString().slice(0, 10) : null);

// GET /api/recurring — list all templates. overdueCount = due days up to today that the schedule has
// not passed yet (active journal templates; others 0). cancelledDueDays = past due days whose journal
// was cancelled, newest first; execute { occurrenceDate } posts one again. lastError holds the server's
// message from the failed run, so it is translated like a top-level error.
router.get('/', async (req, res) => {
  try {
    const templates = await prisma.recurringTemplate.findMany({
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { fullName: true } } },
    });
    const today = businessToday();
    const cancelled = await cancelledDueDays(prisma, templates);
    const data = templates.map((t) => ({
      ...t,
      cancelledDueDays: cancelled.get(t.id) ?? [],
      overdueCount: t.isActive && t.templateType === 'journal' && hasSchedule(t.frequency) ? dueDaysThrough(scheduleOf(t), today).length : 0,
    }));
    return res.json({ data: translateFields(data, requestLanguage(req), ['lastError']) });
  } catch (error) {
    logger.error({ error }, 'GET /recurring error');
    return res.status(500).json({ error: 'Gagal mengambil data template berulang.' });
  }
});

/** Due days the template form previews. */
const PREVIEW_DUE_DAYS = 6;

// GET /api/recurring/schedule-preview: the next due days a template would have if the form were saved as
// it stands, by the same schedule functions as saving and running it. Writes nothing.
router.get('/schedule-preview', async (req, res) => {
  const query = validateBody(SchedulePreviewSchema, req.query, res);
  if (!query) return;

  try {
    const existing = query.templateId === undefined ? undefined : await prisma.recurringTemplate.findUnique({ where: { id: query.templateId } });
    if (existing === null) return res.status(404).json({ error: 'Template tidak ditemukan.' });
    const { frequency } = query;
    const nextDay = requireCalendarDay(query.nextRunDate);
    const anchorDay = anchorDayToStore({
      frequency,
      nextRunDay: nextDay,
      dayOfMonth: query.dayOfMonth ?? null,
      previous: existing && { frequency: existing.frequency, nextRunDay: businessDayOf(existing.nextRunDate), dayOfMonth: existing.dayOfMonth },
    });
    const endDay = query.endDate === undefined ? null : requireCalendarDay(query.endDate);
    return res.json(upcomingDueDays({ frequency, nextDay, anchorDay, endDay }, PREVIEW_DUE_DAYS));
  } catch (error) {
    return handleRouteError(res, error, 'GET /recurring/schedule-preview', 'Gagal memuat pratinjau jatuh tempo.');
  }
});

// POST /api/recurring — create template
router.post('/', async (req: AuthRequest, res) => {
  const body = validateBody(CreateRecurringSchema, req.body, res);
  if (!body) return;

  try {
    const template = await prisma.$transaction(async (tx: Tx) => {
      const nextRunDate = assertNextRunDate({ nextRunDate: body.nextRunDate });
      const endDate = endDateValue(body.endDate) ?? null;
      assertEndCoversNextRun(dayOrNull(endDate), businessDayOf(nextRunDate));
      const templateData = await validatedTemplateData(tx, body.templateType, body.templateData);
      return tx.recurringTemplate.create({
        data: {
          name: body.name,
          templateType: body.templateType,
          frequency: body.frequency,
          dayOfMonth: anchorDayToStore({ frequency: body.frequency, nextRunDay: businessDayOf(nextRunDate), dayOfMonth: body.dayOfMonth }),
          nextRunDate,
          endDate,
          templateData,
          createdBy: req.user!.userId,
        },
      });
    });
    return res.status(201).json(template);
  } catch (error) {
    return handleRouteError(res, error, 'POST /recurring', 'Gagal membuat template berulang.');
  }
});

// PUT /api/recurring/:id — update template. Switching a template back on whose next due day has passed
// needs a new nextRunDate (RECURRING_DATE_PAST), so the days it was off are never posted by surprise.
// Moving the next due day clears lastError: that error was about the due days left behind.
router.put('/:id', async (req, res) => {
  const body = validateBody(UpdateRecurringSchema, req.body, res);
  if (!body) return;

  try {
    const outcome = await prisma.$transaction(async (tx: Tx) => {
      const existing = await tx.recurringTemplate.findUnique({ where: { id: req.params.id as string } });
      if (!existing) return null;

      const templateType = (body.templateType ?? existing.templateType) as RecurringTemplateType;
      // Data is re-validated when it or its type changes, and before a template is switched back on
      // (the stored data may predate these rules).
      const revalidate = body.templateData !== undefined || body.templateType !== undefined || body.isActive === true;
      const templateData = revalidate
        ? await validatedTemplateData(tx, templateType, body.templateData ?? existing.templateData)
        : undefined;
      const reactivated = body.isActive === true && !existing.isActive;
      const storedDay = businessDayOf(existing.nextRunDate);
      if (reactivated && body.nextRunDate === undefined && storedDay < businessToday()) {
        throw new BusinessError(`Jatuh tempo berikutnya (${storedDay}) sudah lewat; isi tanggal berikutnya yang baru untuk mengaktifkan template ini.`, RECURRING_DATE_PAST);
      }
      const nextRunDate = body.nextRunDate === undefined
        ? undefined
        : assertNextRunDate({
          nextRunDate: body.nextRunDate,
          lastPostedDay: await lastPostedDueDay(tx, existing.id),
          previousNextRunDate: reactivated ? null : existing.nextRunDate,
        });
      const endDate = endDateValue(body.endDate);
      if (body.isActive ?? existing.isActive) {
        assertEndCoversNextRun(dayOrNull(endDate === undefined ? existing.endDate : endDate), businessDayOf(nextRunDate ?? existing.nextRunDate));
      }
      const scheduleSent = body.frequency !== undefined || body.dayOfMonth !== undefined || nextRunDate !== undefined;
      const dayOfMonth = scheduleSent
        ? anchorDayToStore({
          frequency: body.frequency ?? existing.frequency,
          nextRunDay: businessDayOf(nextRunDate ?? existing.nextRunDate),
          dayOfMonth: body.dayOfMonth,
          previous: { frequency: existing.frequency, nextRunDay: businessDayOf(existing.nextRunDate), dayOfMonth: existing.dayOfMonth },
        })
        : undefined;

      return tx.recurringTemplate.update({
        where: { id: existing.id },
        data: {
          ...(body.name !== undefined && { name: body.name }),
          ...(body.templateType !== undefined && { templateType: body.templateType }),
          ...(body.frequency !== undefined && { frequency: body.frequency }),
          ...(dayOfMonth !== undefined && { dayOfMonth }),
          ...(nextRunDate !== undefined && { nextRunDate }),
          ...(nextRunDate !== undefined && businessDayOf(nextRunDate) !== storedDay && { lastError: null, lastErrorAt: null }),
          ...(endDate !== undefined && { endDate }),
          ...(templateData !== undefined && { templateData }),
          ...(body.isActive !== undefined && { isActive: body.isActive }),
        },
      });
    });
    if (!outcome) return res.status(404).json({ error: 'Template tidak ditemukan.' });
    return res.json(outcome);
  } catch (error: any) {
    return handleRouteError(res, error, 'PUT /recurring/:id', 'Gagal mengupdate template berulang.');
  }
});

// DELETE /api/recurring/:id — soft delete (set isActive=false)
router.delete('/:id', async (req, res) => {
  try {
    await prisma.recurringTemplate.update({
      where: { id: req.params.id as string },
      data: { isActive: false },
    });
    return res.json({ message: 'Template berulang dinonaktifkan.' });
  } catch (error: any) {
    return handleRouteError(res, error, 'DELETE /recurring/:id', 'Gagal menonaktifkan template berulang.');
  }
});

// POST /api/recurring/:id/execute { occurrenceDate?, confirmDoubtful? }: post the template's current due day now, or with
// occurrenceDate one past due day that has no journal (cancelled, or once jumped over); dated on that
// day, or on the first day of the open period when it is locked or closed (services/recurringExecute.ts).
// A run that fails is refused with its code (400) and, for the current due day, recorded on the template
// (lastError). Nothing is posted or recorded for a template that is not due yet (400 RECURRING_NOT_DUE)
// or has ended (400 RECURRING_ENDED), or for a due day that already has a journal (200
// RECURRING_ALREADY_RAN with that journal). An occurrenceDate that nearby journals may already cover needs
// confirmDoubtful (409 RECURRING_OCCURRENCE_DOUBTFUL names those journals).
router.post('/:id/execute', async (req: AuthRequest, res) => {
  const body = validateBody(ExecuteRecurringSchema, req.body ?? {}, res);
  if (!body) return;

  try {
    const id = req.params.id as string;
    const opts = { userId: req.user!.userId };
    const run = body.occurrenceDate === undefined
      ? await runRecurringTemplate(id, opts)
      : await runOccurrence(id, requireCalendarDay(body.occurrenceDate), { ...opts, confirmDoubtful: body.confirmDoubtful });
    if (run.outcome === 'not_found') return res.status(404).json({ error: 'Template tidak ditemukan.' });
    if (run.outcome === 'failed') return handleRouteError(res, run.error, 'POST /recurring/:id/execute', 'Gagal mengeksekusi template.');
    if (run.outcome === 'not_due') {
      throw new BusinessError(`Template belum jatuh tempo; jatuh tempo berikutnya ${run.dueDay}.`, RECURRING_NOT_DUE);
    }
    if (run.outcome === 'ended') {
      throw new BusinessError(`Template sudah berakhir pada ${run.endDay}; tidak ada jatuh tempo lagi.`, RECURRING_ENDED);
    }
    if (run.outcome === 'already_ran') {
      return res.json({
        success: false,
        code: RECURRING_ALREADY_RAN,
        message: `Jatuh tempo ${run.dueDay} sudah punya jurnal; batalkan jurnalnya dulu bila ingin menjalankan ulang.`,
        result: run.journal,
      });
    }
    return res.json({ success: true, result: run.journal });
  } catch (error) {
    return handleRouteError(res, error, 'POST /recurring/:id/execute', 'Gagal mengeksekusi template.');
  }
});

// POST /api/recurring/:id/catch-up { until, dryRun? }: Finance reviews (dryRun) and confirms the waiting
// due days of one template up to `until`, also past the automatic limit (requires the doc.cancel
// capability). Oldest first, each in its own transaction; the first failure stops the rest. Some posted
// = 200 with `failed` and `remaining`; none posted = the failure's own code (400).
router.post('/:id/catch-up', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  const body = validateBody(CatchUpRecurringSchema, req.body ?? {}, res);
  if (!body) return;

  try {
    const id = req.params.id as string;
    if (body.dryRun) {
      const preview = await previewCatchUp(id, { until: body.until });
      if (!preview) return res.status(404).json({ error: 'Template tidak ditemukan.' });
      return res.json({ dryRun: true, ...translateFields(preview, requestLanguage(req), ['error']) });
    }
    const run = await catchUpTemplate(id, { userId: req.user!.userId, until: body.until! });
    if (!run) return res.status(404).json({ error: 'Template tidak ditemukan.' });
    const failed = run.failed && { dueDay: run.failed.dueDay, code: run.failed.code, error: run.failed.message };
    return res.json({
      success: failed === null,
      posted: run.posted.map((p) => ({ dueDay: p.dueDay, postingDay: p.posting.day, moved: p.posting.moved, id: p.journal.id, entryNumber: p.journal.entryNumber })),
      failed: translateFields(failed, requestLanguage(req), ['error']),
      remaining: run.remaining,
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /recurring/:id/catch-up', 'Gagal menyusulkan jatuh tempo template.');
  }
});

// POST /api/recurring/run-due: post the waiting due days of every due template, each up to its automatic
// limit (requires the doc.cancel capability). Each template runs on its own; a failing one is recorded
// on the template and the rest continue. `posted` = journals posted for the template.
router.post('/run-due', requireCap('doc.cancel'), async (req: AuthRequest, res) => {
  try {
    const runs = await runDueTemplates(req.user!.userId);
    const results = runs.map((r) => ({
      templateId: r.templateId,
      name: r.name,
      success: r.outcome === 'posted',
      posted: r.posted,
      ...(r.outcome !== 'posted' && { error: r.error, code: r.code ?? undefined }),
    }));
    const successCount = results.filter((r) => r.success).length;
    return res.json({
      message: `${successCount}/${runs.length} template dijalankan.`,
      results,
    });
  } catch (error) {
    return handleRouteError(res, error, 'POST /recurring/run-due', 'Gagal menjalankan template berulang.');
  }
});

export default router;
