// The reviewed corrections.csv as journals (plan step 11, PR-11.G1): one group per `key`. Anything in
// the file that is not one clear journal per key refuses the whole file, before a row of it is planned.
import { validateJournalLines, journalLineIssueMessage } from '../../utils/journalLineRules';
import { parseCorrectionsCsv, type CorrectionCsvRow, type CorrectionKind } from './repairCorrections';
import type { Prisma } from '@prisma/client';

export interface CorrectionGroupLine {
  accountNumber: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
  partyCode: string | null;
  from: boolean;
  memo: string;
  /** Account of the line's decision `counter:<account>`: income or expense chosen over Retained Earnings (question #17). */
  counter: string | null;
}

export interface CorrectionGroup {
  key: string;
  kind: CorrectionKind;
  /** YYYY-MM-DD, or '' for the business day of the apply (question #3). */
  date: string;
  finding: string;
  originFiscalYear: string | null;
  originClosed: boolean;
  /** One of its lines has status 'review'. */
  held: boolean;
  /** One of its lines has the decision 'skip'. */
  skipped: boolean;
  lines: readonly CorrectionGroupLine[];
}

/** Columns that belong to the journal, so every line of a key repeats them. */
const SHARED = ['kind', 'date', 'finding', 'originFiscalYear', 'originClosed'] as const satisfies readonly (keyof CorrectionCsvRow)[];
/** Characters a repair sourceKey takes in its last segment (sourceKeys.repair). */
const KEY = /^[A-Za-z0-9_-]+$/;
const DECISION = /^(?:|apply|skip|counter\s*:\s*(\S.*))$/i;

const isDay = (text: string): boolean => {
  const day = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(text);
};
const counterOf = (decision: string): string | null => DECISION.exec(decision)?.[1]?.trim() ?? null;
const isSkip = (r: CorrectionCsvRow): boolean => r.decision.toLowerCase() === 'skip';
/** What tells two lines apart. Retained Earnings stands in for several accounts of a closed year (correctionRows): `counter` names each. */
const lineText = (r: CorrectionCsvRow): string =>
  JSON.stringify([r.accountNumber, r.partyCode, r.debit.toFixed(2), r.credit.toFixed(2), r.from, r.memo, r.counter ?? counterOf(r.decision)]);

function groupProblems(key: string, rows: readonly CorrectionCsvRow[]): string[] {
  const [first] = rows;
  const checked = validateJournalLines(rows.map((r) => ({ accountId: r.accountNumber, debit: r.debit, credit: r.credit })));
  const undecided = rows.filter((r) => r.decision !== '' && !isSkip(r));
  return [
    ...(KEY.test(key) ? [] : ['the key takes only letters, digits, "-" and "_"']),
    ...SHARED.filter((name) => rows.some((r) => r[name] !== first[name])).map((name) => `the lines differ in ${name}`),
    ...(first.date === '' || isDay(first.date) ? [] : [`${first.date} is not a date`]),
    ...rows.filter((r) => !DECISION.test(r.decision)).map((r) => `the decision "${r.decision}" is not apply, skip or counter:<account>`),
    ...(rows.some(isSkip) && undecided.length > 0 ? ['skip leaves out the whole key, another line decides otherwise'] : []),
    // A file pasted together twice would post the double amount, and still balance.
    ...(new Set(rows.map(lineText)).size < rows.length ? ['a line is there twice; add the amounts up in one line if both are meant'] : []),
    ...(checked.ok ? [] : checked.issues.map(journalLineIssueMessage)),
  ];
}

/** Reads the file into groups, in key order. Throws with every problem of every key. */
export function readCorrectionGroups(text: string): CorrectionGroup[] {
  const rows = parseCorrectionsCsv(text);
  if (rows.length === 0) throw new Error('Refused: the corrections CSV has no line');
  const blocks = rows.map((r) => r.key).filter((key, i, keys) => key !== keys[i - 1]);
  const keys = [...new Set(blocks)].sort();
  const groups = keys.map((key) => ({ key, rows: rows.filter((r) => r.key === key) }));
  const problems = groups.flatMap((g) => [
    ...(blocks.filter((k) => k === g.key).length > 1 ? ['the lines are not together: two journals under one key?'] : []), ...groupProblems(g.key, g.rows),
  ].map((problem) => `${g.key}: ${problem}`));
  if (problems.length > 0) throw new Error(`Refused: the corrections CSV cannot be posted, nothing was: ${problems.join('; ')}`);
  return groups.map(({ key, rows: [first, ...rest] }) => ({
    key, kind: first.kind, date: first.date, finding: first.finding, originFiscalYear: first.originFiscalYear, originClosed: first.originClosed,
    held: [first, ...rest].some((r) => r.status === 'review'), skipped: [first, ...rest].some(isSkip),
    lines: [first, ...rest].map((r) => ({
      accountNumber: r.accountNumber, debit: r.debit, credit: r.credit, partyCode: r.partyCode, from: r.from, memo: r.memo, counter: counterOf(r.decision),
    })),
  }));
}
