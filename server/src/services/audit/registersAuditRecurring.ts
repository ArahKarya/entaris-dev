// The recurring section of the read-only registers audit (registersAudit.ts; E8-R6, open question
// #8): what each journal template should have posted against the journals it did post, and what is
// due now. Due days follow the rule 10.R1a introduces: the anchor day of the month, capped at the
// month's last day, counted from the due day and never from the run day. Journals of older versions
// are keyed by their run day, so a due day counts as posted when a live journal of the template is
// keyed from that day up to the day before the next due day.

import { Prisma } from '@prisma/client';
import { addDays, businessDayOf, daysBetween } from '../../utils/businessDate';
import { recurringNarrations } from '../ledger/journalSource';
import { registerAccountsSql } from './registersAuditMoneySql';
import { CATCH_UP_LIMITS, DEFAULT_CATCH_UP_LIMIT, type AuditContext, type AuditFinding, type Tx } from './registersAuditTypes';

export interface TemplateRow {
  id: string;
  name: string;
  frequency: string;
  dayOfMonth: number | null;
  nextRunDate: Date;
  isActive: boolean;
  lastError: string | null;
  templateData: unknown;
}

/** A RECURRING journal that is not cancelled. */
export interface RecurringJournal {
  id: string;
  entryNumber: string;
  date: Date;
  sourceKey: string | null;
  narration: string | null;
  amount: string;
}

/** Days after a due day within which a run still belongs to it, not to a later due day of the same month. */
const LATE_RUN_DAYS = 7;
const DAILY_STEPS: Readonly<Record<string, number>> = { daily: 1, weekly: 7 };
const MONTH_STEPS: Readonly<Record<string, number>> = { monthly: 1, quarterly: 3, yearly: 12 };
const isMonthly = (frequency: string): boolean => DAILY_STEPS[frequency] === undefined;

const monthIndex = (day: string): number => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
const dayOfMonth = (day: string): number => Number(day.slice(8, 10));

/** The anchor day in a month (index = year x 12 + month), capped at the month's last day. */
export function anchorDayIn(index: number, anchor: number): string {
  const [year, month] = [Math.floor(index / 12), index % 12];
  const day = Math.min(anchor, new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10);
}

/** The due day `n` periods after `from` (before it when negative). */
export function dueAfter(frequency: string, from: string, anchor: number, n: number): string {
  if (!isMonthly(frequency)) return addDays(from, n * DAILY_STEPS[frequency]!);
  return n === 0 ? from : anchorDayIn(monthIndex(from) + n * (MONTH_STEPS[frequency] ?? 1), anchor);
}

/** Due days from `first` while `keep` holds. */
function dueDays(t: Schedule, first: string, keep: (day: string) => boolean): string[] {
  const out: string[] = [];
  for (let day = first; keep(day); day = dueAfter(t.frequency, first, t.anchor, out.length)) out.push(day);
  return out;
}

interface Schedule {
  frequency: string;
  anchor: number;
  /** Business day of next_run_date. */
  next: string;
}

const scheduleOf = (t: TemplateRow): Schedule => {
  const next = businessDayOf(t.nextRunDate);
  return { frequency: t.frequency, anchor: t.dayOfMonth ?? dayOfMonth(next), next };
};

/** The due day the first journal belongs to: the last one before it, unless the run came early in its month. */
function firstDue(s: Schedule, run: string): string {
  if (!isMonthly(s.frequency)) return run;
  const same = anchorDayIn(monthIndex(run), s.anchor);
  const before = anchorDayIn(monthIndex(run) - 1, s.anchor);
  return same > run && daysBetween(before, run) <= LATE_RUN_DAYS ? before : same;
}

export interface DueHistory {
  /** Due days up to today and before the next run without a journal; `early` = a journal earlier in that month, more than LATE_RUN_DAYS after the previous due day. */
  missing: { day: string; early: string | null }[];
  /** Missing due days after the last posted one: next_run_date jumped over them. */
  skippedByNextRun: string[];
  /** Days of the month the journals carry; a run on its due day or the day after counts as the anchor. */
  runDays: number[];
}

/** Compares the due days of a schedule up to `today` with the days its journals are keyed on (sorted or not). */
export function dueHistory(s: Schedule, journalDays: readonly string[], today: string): DueHistory {
  const runs = [...new Set(journalDays)].sort();
  if (runs.length === 0) return { missing: [], skippedByNextRun: [], runDays: [] };
  const first = firstDue(s, runs[0]!);
  const due = dueDays(s, first, (day) => day < s.next && day <= today);
  const covered = due.map((day, i) => {
    const until = due[i + 1] ?? dueAfter(s.frequency, first, s.anchor, i + 1);
    return runs.some((r) => r >= day && r < until);
  });
  // A next run on the day after belongs to this due day, like a journal of that day: not missing yet.
  const awaitsNextRun = (day: string, i: number): boolean =>
    s.next === addDays(day, 1) && s.next < dueAfter(s.frequency, first, s.anchor, i + 1);
  const early = (day: string, i: number): string | null => {
    const previous = dueAfter(s.frequency, first, s.anchor, i - 1);
    return isMonthly(s.frequency)
      ? runs.find((r) => r < day && r.slice(0, 7) === day.slice(0, 7) && daysBetween(previous, r) > LATE_RUN_DAYS) ?? null
      : null;
  };
  const missing = due.map((day, i) => ({ day, early: covered[i] ? null : early(day, i), covered: covered[i]!, awaited: awaitsNextRun(day, i) }))
    .filter((d) => !d.covered && (d.early !== null || !d.awaited));
  const lastPosted = due.filter((day, i) => covered[i] || early(day, i) !== null).pop() ?? '';
  const runDays = runs.map((r) => {
    const own = [...due].reverse().find((d) => d <= r) ?? first;
    return r === own || r === addDays(own, 1) ? s.anchor : dayOfMonth(r);
  });
  return {
    missing: missing.map(({ day, early: run }) => ({ day, early: run })),
    skippedByNextRun: missing.map((m) => m.day).filter((day) => day > lastPosted),
    runDays: [...new Set(runDays)].sort((a, b) => a - b),
  };
}

const itemsOf = (t: TemplateRow): { accountId?: unknown; debit?: unknown }[] => {
  const items = (t.templateData as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? items : [];
};

/** One run of the template: its debit total, or null when the stored amounts are not numbers. */
function amountOf(t: TemplateRow): Prisma.Decimal | null {
  try {
    return itemsOf(t).reduce((sum, i) => sum.add(new Prisma.Decimal(String(i.debit ?? 0))), new Prisma.Decimal(0));
  } catch {
    return null;
  }
}

const shown = (days: readonly (string | number)[], max = 12): string => days.slice(0, max).join(', ') + (days.length > max ? ', ...' : '');

/** The findings of one journal template; `registerRoles` = register accounts and their roles. */
export function templateFindings(
  t: TemplateRow, journalDays: readonly string[], today: string, registerRoles: ReadonlyMap<string, string> = new Map(),
): AuditFinding[] {
  const s = scheduleOf(t);
  const amount = amountOf(t);
  const label = `${t.frequency}${isMonthly(t.frequency) ? `, day ${t.dayOfMonth ?? 'not set'}` : ''}${t.isActive ? '' : ', inactive'}`;
  const finding = (cause: string, date: string | null, runs: number | null, detail: string): AuditFinding => ({
    cause, key: t.id, document: t.name, date, who: t.frequency, amount: runs === null ? null : amount?.mul(runs).toFixed(2) ?? null, detail: `${label}: ${detail}`,
  });
  const out: AuditFinding[] = [];
  if (t.isActive && s.next < today) {
    const due = dueDays(s, s.next, (day) => day <= today);
    const limit = CATCH_UP_LIMITS[t.frequency] ?? DEFAULT_CATCH_UP_LIMIT;
    out.push(finding(due.length > limit ? 'backlog-needs-confirmation' : 'backlog', s.next, due.length,
      `${due.length} journal(s) due up to ${today} (automatic up to ${limit}): ${shown(due)}${t.lastError ? `; last error: ${t.lastError}` : ''}`));
  }
  const h = dueHistory(s, journalDays, today);
  for (const m of h.missing) {
    out.push(m.early === null
      ? finding('due-without-journal', m.day, 1, 'no journal from this due day up to the next one')
      : finding('due-posted-early', m.day, 1, `no journal from this due day on, but one earlier in the month (${m.early})`));
  }
  if (isMonthly(t.frequency)) {
    if (h.skippedByNextRun.length > 0) {
      out.push(finding('next-run-skips-month', s.next, h.skippedByNextRun.length, `next run ${s.next} jumps over ${shown(h.skippedByNextRun)}`));
    }
    if (h.runDays.length > 1) out.push(finding('run-day-varies', s.next, null, `journals on days ${shown(h.runDays)} of the month; finance decides the day`));
    if (t.dayOfMonth === null) out.push(finding('day-of-month-missing', s.next, null, `would become day ${s.anchor}, from the next run ${s.next}`));
    else if (t.dayOfMonth > 28) out.push(finding('day-of-month-29-31', s.next, null, 'falls on the last day of shorter months'));
  }
  for (const id of new Set(itemsOf(t).map((i) => String(i.accountId ?? '')).filter((a) => registerRoles.has(a)))) {
    out.push(finding('template-on-register-account', s.next, 1, `line on ${registerRoles.get(id)}`));
  }
  return out;
}

const journalFinding = (cause: string, key: string, j: RecurringJournal, who: string | null, detail: string): AuditFinding =>
  ({ cause, key, document: j.entryNumber, date: businessDayOf(j.date), who, amount: new Prisma.Decimal(j.amount).toFixed(2), detail });

/** Findings over all journal templates and the live RECURRING journals (cancelled ones left out by the caller). */
export function recurringFindings(
  templates: readonly TemplateRow[], journals: readonly RecurringJournal[], today: string, registerRoles?: ReadonlyMap<string, string>,
): AuditFinding[] {
  // RECURRING:<template>:<run day> (sourceKeys.recurring); a journal without a key belongs to the template with its narration.
  const matches = (t: TemplateRow, j: RecurringJournal): boolean =>
    (j.sourceKey ? j.sourceKey.split(':')[1] === t.id : j.narration !== null && recurringNarrations([t]).has(j.narration));
  const dayOf = (j: RecurringJournal): string => j.sourceKey?.split(':')[2] ?? businessDayOf(j.date);
  const keyed = new Map<string, RecurringJournal[]>();
  for (const j of journals) if (j.sourceKey) keyed.set(j.sourceKey, [...(keyed.get(j.sourceKey) ?? []), j]);
  return [
    ...templates.flatMap((t) => templateFindings(t, journals.filter((j) => matches(t, j)).map(dayOf), today, registerRoles)),
    ...[...keyed].filter(([, js]) => js.length > 1).map(([key, js]) =>
      journalFinding('duplicate-source-key', key, js[0]!, null, `${js.length} live journals with one key: ${js.map((j) => j.entryNumber).join(', ')}`)),
    ...journals.filter((j) => !j.sourceKey).map((j) => {
      const own = templates.filter((t) => matches(t, j)).map((t) => t.name);
      return journalFinding('journal-without-key', j.id, j, own.join(', ') || null, `${j.narration ?? '-'}; template by narration: ${own.join(', ') || 'none'}`);
    }),
  ];
}

export async function runRecurring(tx: Tx, ctx: AuditContext): Promise<AuditFinding[]> {
  const templates = await tx.$queryRaw<TemplateRow[]>`
    SELECT id, name, frequency, day_of_month AS "dayOfMonth", next_run_date AS "nextRunDate", is_active AS "isActive", last_error AS "lastError",
           template_data AS "templateData"
      FROM recurring_templates WHERE template_type = 'journal' ORDER BY name, id`;
  // The rows of the unique index 10.R1a creates: every status but Cancelled.
  const journals = await tx.$queryRaw<RecurringJournal[]>`
    SELECT je.id, je.entry_number AS "entryNumber", je.date, je.source_key AS "sourceKey", je.narration,
           (SELECT COALESCE(SUM(ji.debit), 0) FROM journal_entry_accounts ji WHERE ji.journal_entry_id = je.id)::text AS amount
      FROM journal_entries je WHERE je.source_type::text = 'RECURRING' AND je.status::text <> 'Cancelled' ORDER BY je.date, je.entry_number`;
  const accounts = await tx.$queryRaw<{ id: string; label: string }[]>`
    SELECT a.id, a."accountNumber" || ' ' || a.name || ' (' || g.roles || ')' AS label FROM (${registerAccountsSql}) g JOIN accounts a ON a.id = g.account_id`;
  return recurringFindings(templates, journals, ctx.today, new Map(accounts.map((a) => [a.id, a.label])));
}
