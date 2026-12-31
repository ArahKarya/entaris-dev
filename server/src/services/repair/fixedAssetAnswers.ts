// What the accountant tells about old disposals (plan step 11 PR-11.A1, questions #13 and #21), in a CSV given
// with --answers. The script guesses none of it: an asset whose line lacks an answer stays `review`.
//
// The columns are added to the CSV of the first dry run, so one file answers and decides
// (--answers a.csv --decisions a.csv). Read by `key` (ASSET-<asset id>):
//   kind                 SALE | SCRAP | LOST; JOURNALLED = a manual journal took the asset off the ledger
//                        already, NOT_IN_LEDGER = gone before the cut-over date and never in the opening balance.
//                        Nothing is posted for these two: decide accept, and the asset no longer counts as part of
//                        the ledger, which an import of the other assets needs
//   opening_accumulated  accumulated depreciation up to the day before the opening day, without the months this
//                        asset posted itself (asset owned before the cut-over date, also with JOURNALLED)
//   remaining_months     months left from the opening day, only when the asset has no unposted month left
//   journal              number of the purchase journal, for an asset bought after the cut-over date; with
//                        JOURNALLED the number of that manual journal, without it accept is not offered
//   closed_months        IN_OPENING | ARREARS: months of closed years that were never posted
//   proceeds             booked:<journal number> (that journal received the money at the time; add @<account> when
//                        it credits the price on more than one account) | account:<account> (never booked: received
//                        there now; add " not:<journal>,<journal>" for journals with the same amount that are other
//                        money) | none
//   bank_proof           reference of the bank statement or the receipt; needed for every asset sold for money
//   acknowledge_unposted yes: months that were never charged end up in the gain or loss
//
// The answers become part of the plan row and of its fingerprint, so a file edited after the approval
// changes the row and it is not written.
import { z } from 'zod';
import { ASSET_KEY } from '../assets/settledDisposals';
import { csvColumns, readCsv } from './repairManifest';
import type { RepairPlanRow } from './repairPlan';

export { ASSET_KEY };
export const JOURNALLED = 'JOURNALLED';
export const NEVER_IN_LEDGER = 'NOT_IN_LEDGER';

/**
 * Why an asset cannot be caught up as it is answered; `why` is the cause of its plan row. `settle`: there is
 * nothing to journal for it, and the decision that says so can be taken ('offered') or was ('taken').
 */
export class NotReady extends Error {
  readonly why: string;
  readonly settle?: 'offered' | 'taken';
  constructor(why: string, reason: string, settle?: 'offered' | 'taken') {
    super(reason);
    this.why = why;
    this.settle = settle;
  }
}

const BOOKED = /^booked:([^\s@]+)(?:@(\S+))?$/;

/** The journal that booked the money then, and the account it credited when the accountant named it. */
export function bookedAnswer(proceeds: string): { journal: string; account: string | null } | null {
  const match = BOOKED.exec(proceeds);
  return match && { journal: match[1], account: match[2] ?? null };
}

// A spreadsheet with an Indonesian locale writes ',' for '.'; thousand separators are refused.
const amount = z.string().regex(/^(\d+([.,]\d{1,2})?)?$/).transform((v) => v.replace(',', '.'));
const shape = {
  kind: z.enum(['', 'SALE', 'SCRAP', 'LOST', JOURNALLED, NEVER_IN_LEDGER]),
  opening_accumulated: amount,
  remaining_months: z.string().regex(/^([1-9]\d{0,3})?$/),
  journal: z.string(),
  closed_months: z.enum(['', 'IN_OPENING', 'ARREARS']),
  proceeds: z.string().regex(/^(none|booked:[^\s@]+(@\S+)?|account:\S+( not:[^\s,;]+([,;][^\s,;]+)*)?)?$/),
  bank_proof: z.string(),
  acknowledge_unposted: z.enum(['', 'yes']),
};
const schema = z.object(shape);
export type AssetAnswers = z.infer<typeof schema>;
export const ANSWER_COLUMNS = Object.keys(shape) as (keyof AssetAnswers)[];

/** Key -> answers of the lines about an asset that hold at least one; any line it cannot read stops the file. */
export function parseAssetAnswers(text: string): Map<string, AssetAnswers> {
  const present = csvColumns(text);
  const missing = ['key', ...ANSWER_COLUMNS].filter((c) => !present.includes(c));
  if (missing.length > 0) throw new Error(`The answers file lacks the columns: ${missing.join(', ')}`);
  const answers = new Map<string, AssetAnswers>();
  for (const [i, record] of readCsv(text).entries()) {
    const key = record.key.trim();
    const given = Object.fromEntries(ANSWER_COLUMNS.map((c) => [c, record[c].trim()]));
    if (Object.values(given).every((v) => v === '')) continue;
    const parsed = schema.safeParse(given);
    const problem = !key.startsWith(ASSET_KEY) ? 'only the ASSET- rows take answers'
      : answers.has(key) ? `${key} is answered twice`
        : parsed.success ? null : parsed.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`).join('; ');
    if (problem || !parsed.success) throw new Error(`The answers file cannot be used: line ${i + 2}: ${problem}`);
    answers.set(key, parsed.data);
  }
  return answers;
}

/** The answers a plan row was made with; they are written into its detail. */
export const answersOf = ({ detail }: Pick<RepairPlanRow, 'detail'>): AssetAnswers =>
  schema.parse(Object.fromEntries(ANSWER_COLUMNS.map((c) => [c, String(detail[c] ?? '')])));
