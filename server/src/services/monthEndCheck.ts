// The month-end check (plan step 13 PR-13.M1): what is still open in one month, before the accountant locks
// it. It runs every check of the year-close checklist over the month instead of the year, baseline
// included, then the month-only ones (monthEndOnlyChecks.ts). Read-only: it locks and closes nothing.
//
// A check that reads rows by date gets the month's bounds; one that reads them by fiscal year
// (byFiscalYear) keeps the items dated in the month, and items dated outside the year they are booked to
// go to the year's nearest month; one that compares today's balances has its own as-of form (runMonth).
// So twelve months without a failing check leave the year-close checklist nothing new to block on, and
// posting in a later month does not make an earlier one fail. What has no date, like the status of a
// delivery note or of an STT, is today's; so is whether a past difference still exists (historyOnly).
import { Prisma } from '@prisma/client';
import { businessMonthRange } from '../utils/businessDate';
import { BusinessError } from '../utils/errors';
import { FISCAL_YEAR_MISSING, fiscalYearRange } from '../utils/periodGuard';
import { closeChecks, failingChecks, runCloseCheck, type CloseCheckResult } from './fiscalYearClose';
import { CLOSE_CHECK_ITEM_LIMIT, type CloseCheck, type CloseCheckItem, type CloseCheckMonth } from './fiscalYearCloseTypes';
import { MONTH_ONLY_CHECKS } from './monthEndOnlyChecks';

type Tx = Prisma.TransactionClient;

export const MONTH_INVALID = 'MONTH_INVALID';
export const MONTH_CHECK_UNKNOWN = 'MONTH_CHECK_UNKNOWN';
/** The month belongs to more than one fiscal year. */
export const MONTH_SPANS_YEARS = 'MONTH_SPANS_YEARS';

/** Items per check in the full answer, which has to fit one tool result (mcp/constants.ts MAX_RESULT_CHARS). */
export const MONTH_ITEM_LIMIT = 10;

export interface MonthEndCheck {
  /** YYYY-MM. */
  month: string;
  startDay: string;
  endDay: string;
  /** False while the month is not over: due days still to come are listed too. */
  ended: boolean;
  fiscalYear: { id: string; name: string; startDay: string; endDay: string; isClosed: boolean };
  /** No check fails, warnings included. */
  clean: boolean;
  /** Failing checks that would also refuse closing the year. */
  blocking: number;
  warnings: number;
  /** Failing ones first, blocking before warnings; only the one asked for with `checkId`. */
  checks: CloseCheckResult[];
}

/** The month inside its fiscal year; a year that starts or ends inside the month cuts it. */
async function loadMonth(tx: Tx, month: string, today: string): Promise<{ period: CloseCheckMonth; isClosed: boolean }> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BusinessError('Bulan harus berformat YYYY-MM.', MONTH_INVALID);
  const [year, month1] = month.split('-').map(Number) as [number, number];
  const { firstDay, lastDay, gte, lt } = businessMonthRange(year, month1);
  const years = (await tx.fiscalYear.findMany({ orderBy: { startDate: 'asc' } }))
    .map((fy) => ({ fy, range: fiscalYearRange(fy) }))
    .filter(({ range }) => range.startDay <= lastDay && range.endDay >= firstDay);
  const [own] = years;
  if (!own) throw new BusinessError(`Belum ada tahun buku untuk bulan ${month}.`, FISCAL_YEAR_MISSING);
  if (years.length > 1) {
    throw new BusinessError(`Bulan ${month} masuk lebih dari satu tahun buku; periksa lewat daftar cek tutup buku tiap tahunnya.`, MONTH_SPANS_YEARS);
  }
  const { fy, range } = own;
  const [cutStart, cutEnd] = [range.startDay > firstDay, range.endDay < lastDay];
  return {
    isClosed: fy.isClosed,
    period: {
      id: fy.id, name: fy.name, startDate: fy.startDate, endDate: fy.endDate, month, today,
      startDay: cutStart ? range.startDay : firstDay, gte: cutStart ? range.gte : gte,
      endDay: cutEnd ? range.endDay : lastDay, lt: cutEnd ? range.lt : lt,
      yearStartDay: range.startDay, yearEndDay: range.endDay, yearGte: range.gte,
    },
  };
}

function datedIn(month: CloseCheckMonth, { date }: CloseCheckItem): boolean {
  if (date === undefined) return true;
  const inYear = date < month.yearStartDay ? month.yearStartDay : date > month.yearEndDay ? month.yearEndDay : date;
  return inYear >= month.startDay && inYear <= month.endDay;
}

/** The check as it runs for a month. */
function forMonth(check: CloseCheck, month: CloseCheckMonth): CloseCheck {
  return {
    ...check,
    async run(tx, period) {
      if (check.runMonth) return check.runMonth(tx, month);
      const outcome = await check.run(tx, period);
      if (!check.byFiscalYear) return outcome;
      const items = outcome.items.filter((item) => datedIn(month, item));
      return { count: items.length, items };
    },
  };
}

/** A blocking check that only found differences of the past warns: the year close does not refuse for them. */
function monthSeverity(result: CloseCheckResult): CloseCheckResult {
  const counted = result.items.filter((i) => !i.baselined);
  return counted.length > 0 && counted.every((i) => i.historyOnly) ? { ...result, severity: 'warn' } : result;
}

const rank = (c: CloseCheckResult): number => (c.status === 'ok' ? 2 : c.severity === 'block' ? 0 : 1);

/**
 * Checks `month` (YYYY-MM) as of now, in the caller's transaction. `today` is the business day it runs on.
 * With `checkId` the answer lists that check alone with up to CLOSE_CHECK_ITEM_LIMIT items; clean, blocking
 * and warnings stay about the whole month.
 */
export async function runMonthEndCheck(tx: Tx, input: { month: string; today: string; checkId?: string }): Promise<MonthEndCheck> {
  const all = [...closeChecks(), ...MONTH_ONLY_CHECKS];
  if (input.checkId !== undefined && !all.some((c) => c.id === input.checkId)) {
    throw new BusinessError(`Pemeriksaan "${input.checkId}" tidak dikenal.`, MONTH_CHECK_UNKNOWN);
  }
  const { period, isClosed } = await loadMonth(tx, input.month, input.today);
  const results: CloseCheckResult[] = [];
  for (const check of all) results.push(monthSeverity(await runCloseCheck(tx, forMonth(check, period), period)));
  const [blocking, warnings] = [failingChecks(results, 'block'), failingChecks(results, 'warn')];
  const limit = input.checkId === undefined ? MONTH_ITEM_LIMIT : CLOSE_CHECK_ITEM_LIMIT;
  return {
    month: input.month, startDay: period.startDay, endDay: period.endDay, ended: period.endDay < input.today,
    fiscalYear: { id: period.id, name: period.name, startDay: period.yearStartDay, endDay: period.yearEndDay, isClosed },
    clean: blocking + warnings === 0, blocking, warnings,
    checks: results
      .filter((c) => input.checkId === undefined || c.id === input.checkId)
      .sort((a, b) => rank(a) - rank(b))
      .map((c) => ({ ...c, items: c.items.slice(0, limit) })),
  };
}
