// Which tools can be summarised, and what their approval holds on to (plan step 13 §2.3). The daily families
// (requestFamilies.ts) say themselves what must not change; every other one is bound to its own summary:
// when what the approver read is no longer true, the request is not carried out.

import Decimal from 'decimal.js';
import { BusinessError } from '../utils/errors';
import { hashArgs } from './callLog';
import { ArgsError } from './execute';
import { CANCEL_FAMILIES } from './requestCancels';
import { DECISION_FAMILIES } from './requestDecisions';
import { DAILY_FAMILIES, DAILY_READERS, money, type ContentReader, type Family, type FamilyInput, type FamilySummary, type ReaderInput } from './requestFamilies';
import { FINANCE_FAMILIES } from './requestFinance';
import { REST_FAMILIES } from './requestRests';
import { STOCK_FAMILIES } from './requestStock';

export interface BoundSummary extends FamilySummary {
  /** What else must still be the same at the approval and the summary does not show. */
  fixed?: unknown;
  /** Per line, how far rounding alone may move its value; for a family that is `rounded`. */
  slack?: Decimal[];
}

export interface BoundFamily {
  read: (input: ReaderInput) => Promise<BoundSummary>;
  /** Refuses a requester whom the route would not show the document. */
  mayRead?: (input: FamilyInput) => Promise<void>;
  /** Its value follows the stock average, which every posting of the item rounds. */
  rounded?: true;
}

const BOUND: Readonly<Record<string, BoundFamily>> = { ...STOCK_FAMILIES, ...FINANCE_FAMILIES, ...CANCEL_FAMILIES, ...DECISION_FAMILIES, ...REST_FAMILIES };

interface Figures { rest: unknown; values: (string | null)[] }
interface BoundContent { summary: FamilySummary; figures: Figures; slack: Decimal[]; refused: boolean }

/** The summary without names, which may be corrected while the request waits (a family puts the ids behind them in `fixed`); as JSON, because it is stored with the request. */
function figuresOf({ state, tanggal, rujukan = [], lines = [], total, fixed }: BoundSummary): Figures {
  const figures: Figures = {
    // Lines with a value add up to the total, and are compared one by one.
    rest: [state, tanggal, rujukan.map((r) => [r.nomor, r.jumlah]), lines.map((l) => [l.arah, l.qty, l.tanggal, l.harga]), total && !lines.some((l) => l.jumlah) ? money(total) : null, fixed ?? null],
    values: lines.map((l) => l.jumlah ?? null),
  };
  return JSON.parse(JSON.stringify(figures)) as Figures;
}

const boundReader = ({ read, rounded }: BoundFamily): ContentReader => ({
  read: async (input): Promise<BoundContent> => {
    try {
      const { fixed, slack = [], ...summary } = await read(input);
      return { summary, figures: figuresOf({ ...summary, fixed }), slack, refused: false };
    } catch (err) {
      if (!(err instanceof BusinessError || err instanceof ArgsError)) throw err;
      const summary: FamilySummary = { state: 'tidak_diketahui', warnings: ['tidak_lolos'] };
      return { summary, figures: figuresOf(summary), slack: [], refused: true };
    }
  },
  fixed: (content) => (content as BoundContent).figures,
  ...(rounded ? { sameButRounding } : {}),
});

/** Stock that moved is refused by the route itself, which names the items. */
function sameButRounding(shown: unknown, content: unknown): boolean {
  const { figures, slack, refused } = content as BoundContent;
  if (refused) return true;
  const before = shown as Figures | undefined;
  return !!before && hashArgs([before.rest]) === hashArgs([figures.rest]) && before.values.length === figures.values.length
    && figures.values.every((v, i) => new Decimal(v ?? 0).minus(before.values[i] ?? 0).abs().lte(slack[i] ?? 0));
}

const boundFamily = ({ mayRead }: BoundFamily): Family => async (input) => {
  await mayRead?.(input);
  return (input.content as BoundContent).summary;
};

const mapped = <T>(make: (family: BoundFamily) => T): Record<string, T> => Object.fromEntries(Object.entries(BOUND).map(([tool, family]) => [tool, make(family)]));

export const CONTENT_READERS: Readonly<Record<string, ContentReader>> = { ...DAILY_READERS, ...mapped(boundReader) };
export const FAMILIES: Readonly<Record<string, Family>> = { ...DAILY_FAMILIES, ...mapped(boundFamily) };
