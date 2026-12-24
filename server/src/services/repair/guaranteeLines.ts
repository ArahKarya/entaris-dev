// Guarantees the accountant names for the balance of account 1.8 nobody registered (plan step 11 PR-11.A2,
// question #13), in a CSV given with --guarantees. One line is one guarantee paid before the cut-over date:
//   ref                   the accountant's own number of the line, unique in the file; the plan row is REG-<ref>
//   party                 name or id of the party the guarantee was paid to
//   guarantee_type        Penawaran | Pelaksanaan | Pemeliharaan | Lainnya
//   project_name
//   reference_no          letter or contract number, optional
//   deposit_date          YYYY-MM-DD, the day the money left
//   amount                what was still out on the opening day, not what was paid at first
//   expected_return_date  YYYY-MM-DD, optional
//   notes                 optional
//   not_a_duplicate       yes: the same party paid another guarantee of this amount on this day
//
// Two lines on the same balance are weighed in the order of their ref. Every column is part of the
// fingerprint of the plan row, so a line edited after the approval is not written.
import { CreateProjectGuaranteeSchema } from '../../utils/schemas';
import type { ExistingGuaranteeInput } from '../guarantees/guaranteeOpening';
import { csvColumns, readCsv } from './repairManifest';
import type { RepairPlanRow } from './repairPlan';

export const LINE_COLUMNS = [
  'ref', 'party', 'guarantee_type', 'project_name', 'reference_no', 'deposit_date', 'amount', 'expected_return_date', 'notes', 'not_a_duplicate',
] as const;
export type GuaranteeLine = Readonly<Record<(typeof LINE_COLUMNS)[number], string>>;

const REF = /^[A-Za-z0-9._-]+$/;
/** A spreadsheet with an Indonesian locale writes ',' for '.'; thousand separators are refused. */
const AMOUNT = /^\d+([.,]\d{1,2})?$/;

/** The line as the registration service takes it. */
export function guaranteeInputOf(line: GuaranteeLine, partyId: string): ExistingGuaranteeInput {
  return {
    date: line.deposit_date, partyId, guaranteeType: line.guarantee_type as ExistingGuaranteeInput['guaranteeType'], projectName: line.project_name,
    referenceNo: line.reference_no || null, amount: Number(line.amount), expectedReturnDate: line.expected_return_date || null, notes: line.notes || null,
  };
}

/** Any party id passes here: the plan looks the party up. */
const ANY_PARTY = '00000000-0000-4000-8000-000000000000';

function problemsOf(line: GuaranteeLine): string[] {
  const parsed = CreateProjectGuaranteeSchema.safeParse({ ...guaranteeInputOf(line, ANY_PARTY), registerOnly: true });
  return [
    ...(REF.test(line.ref) ? [] : ['ref takes letters, digits, ".", "_" and "-" only']),
    ...(line.party ? [] : ['party is empty']),
    ...(AMOUNT.test(line.amount) ? [] : [`amount "${line.amount}" is not a plain number`]),
    ...(['', 'yes'].includes(line.not_a_duplicate) ? [] : ['not_a_duplicate is yes or empty']),
    ...(parsed.success ? [] : parsed.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`)),
  ];
}

const textKey = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

/** Same party, day and amount: the same guarantee, unless the accountant says otherwise. */
export interface LooseIdentity { partyId: string; day: string; amount: string }
export const looseKey = ({ partyId, day, amount }: LooseIdentity): string => [partyId, day, Number(amount).toFixed(2)].join('|');
/** Same in every column that names it: the same guarantee, whatever the accountant says. */
export const exactKey = (g: LooseIdentity & { type: string; project: string; reference: string | null }): string =>
  [looseKey(g), g.type, textKey(g.project), textKey(g.reference ?? '')].join('|');

/** The guarantees of the file in the order of their ref; any line it cannot read stops the whole file. */
export function parseGuaranteeLines(text: string): GuaranteeLine[] {
  const present = csvColumns(text);
  const missing = LINE_COLUMNS.filter((c) => !present.includes(c));
  if (missing.length > 0) throw new Error(`The guarantees file lacks the columns: ${missing.join(', ')}`);
  const lines = readCsv(text).map((record) => Object.fromEntries(LINE_COLUMNS.map((c) => [c, record[c].trim()])) as GuaranteeLine);
  const given = lines.map((line) => ({ ...line, amount: AMOUNT.test(line.amount) ? line.amount.replace(',', '.') : line.amount }));
  const problems = given.flatMap((line, i) => {
    const repeated = given.findIndex((other) => other.ref === line.ref) !== i ? [`ref ${line.ref} is used twice`] : [];
    return [...problemsOf(line), ...repeated].map((p) => `line ${i + 2}: ${p}`);
  });
  if (problems.length > 0) throw new Error(`The guarantees file cannot be used: ${problems.join('; ')}`);
  return [...given].sort((a, b) => (a.ref < b.ref ? -1 : 1));
}

/** The line a plan row was made of; the plan writes every column into its detail. */
export const lineOf = ({ detail }: Pick<RepairPlanRow, 'detail'>): GuaranteeLine =>
  Object.fromEntries(LINE_COLUMNS.map((c) => [c, String(detail[c] ?? '')])) as unknown as GuaranteeLine;
