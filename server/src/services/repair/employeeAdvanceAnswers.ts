// Who owes what, as the accountant answers it for the employee advance repair (plan step 11 PR-11.A3, question
// #13), in a CSV given with --answers. The script guesses no name: a cash book row without an answer stays `review`.
//
// The file is the CSV of the first dry run with the column `employee` (a username) added, so one file answers
// and decides (--answers a.csv --decisions a.csv). The columns `notes` and `decision` are optional. Two kinds of lines are read:
//   ADV-<row id>, RET-<row id>  the employee of that cash book row
//   OPENING                     added by the accountant, one line per employee: `amount` is what they owe of the
//                               money nobody is named for, `date` (YYYY-MM-DD) since when, blank for the
//                               cut-over date, or the next open year when that year is closed; `decision` = skip
//                               leaves the line out, blank or apply keeps it
import Decimal from 'decimal.js';
import { z } from 'zod';
import { normalizeDecision } from './repairApproval';
import { csvColumns, readCsv } from './repairManifest';
import type { RepairPlanRow } from './repairPlan';

/** Row keys. The rows are written in key order: advances, openings, requests, what is left, then the returns that need the first two. */
export const ADVANCE_KEY = 'ADV-';
export const OPENING_KEY = 'OPENING-';
export const REQUEST_KEY = 'PR-';
export const REST_KEY = 'REST-';
export const RETURN_KEY = 'RET-';

/** Key of the lines the accountant adds; their decision is read here, not matched with a plan row. */
export const OPENING_LINE = 'OPENING';

export interface OpeningAnswer {
  employee: string;
  /** With two decimals. */
  amount: string;
  /** YYYY-MM-DD; undefined for the default day. */
  day: string | undefined;
  notes: string;
}

export interface AdvanceAnswers {
  /** Cash book row key -> username. */
  employees: ReadonlyMap<string, string>;
  openings: readonly OpeningAnswer[];
}

export const NO_ADVANCE_ANSWERS: AdvanceAnswers = { employees: new Map(), openings: [] };

const COLUMNS = ['key', 'employee', 'amount', 'date'] as const;
const takesEmployee = (key: string): boolean => key.startsWith(ADVANCE_KEY) || key.startsWith(RETURN_KEY);

const openingSchema = z.object({
  // A spreadsheet with an Indonesian locale writes ',' for '.'; thousand separators are refused.
  amount: z.string().regex(/^\d+([.,]\d{1,2})?$/).transform((v) => new Decimal(v.replace(',', '.')).toFixed(2)).refine((v) => !new Decimal(v).isZero()),
  date: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/),
});

const refuse = (line: number, problem: string): never => { throw new Error(`The answers file cannot be used: line ${line}: ${problem}`); };

/** Reads the file; a line without an employee answers nothing, any other line it cannot use stops the file. */
export function parseAdvanceAnswers(text: string): AdvanceAnswers {
  const present = csvColumns(text);
  const missing = COLUMNS.filter((c) => !present.includes(c));
  if (missing.length > 0) throw new Error(`The answers file lacks the columns: ${missing.join(', ')}`);
  const employees = new Map<string, string>();
  const openings: OpeningAnswer[] = [];
  for (const [i, record] of readCsv(text).entries()) {
    const [key, employee, amount, date] = COLUMNS.map((c) => record[c].trim());
    const line = i + 2;
    if (key === OPENING_LINE || key.startsWith(OPENING_KEY)) {
      const decision = normalizeDecision(record.decision ?? '');
      if (!['', 'apply', 'skip'].includes(decision)) refuse(line, `an OPENING line is decided with skip or apply, not "${decision}"`);
      if ((record.counter ?? '').trim() !== '') refuse(line, 'an OPENING line takes no counter account');
      if (decision === 'skip') continue;
      if (employee === '') refuse(line, 'an OPENING line names its employee');
      const parsed = openingSchema.safeParse({ amount, date });
      if (!parsed.success) return refuse(line, parsed.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; '));
      openings.push({ employee, amount: parsed.data.amount, day: parsed.data.date || undefined, notes: (record.notes ?? '').trim() });
    } else if (employee !== '') {
      if (!takesEmployee(key)) refuse(line, `only the ${ADVANCE_KEY} and ${RETURN_KEY} rows and OPENING lines take an employee`);
      if (employees.has(key)) refuse(line, `${key} is answered twice`);
      employees.set(key, employee);
    }
  }
  return { employees, openings };
}

/** The answers approved plan rows were made with, read back from the rows. */
export function answersOfRows(rows: readonly Pick<RepairPlanRow, 'key' | 'amount' | 'detail'>[]): AdvanceAnswers {
  const text = (v: string | number | null | undefined): string => (v === null || v === undefined ? '' : String(v));
  return {
    employees: new Map(rows.filter((r) => takesEmployee(r.key)).map((r) => [r.key, text(r.detail.employee)])),
    openings: rows.filter((r) => r.key.startsWith(OPENING_KEY)).map((r) => ({
      employee: text(r.detail.employee), amount: r.amount!.toFixed(2), day: text(r.detail.date), notes: text(r.detail.notes),
    })),
  };
}
