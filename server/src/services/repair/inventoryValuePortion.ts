// How much of an error in an item's rows the stock on hand still carries (plan step 11 PR-11.I3), pure:
// the stock on hand times the change of the average between two replays of the item's rows, with the error
// and without it. What went out took its part along.
import Decimal from 'decimal.js';
import { BusinessError } from '../../utils/errors';
import { INVENTORY_VALUE_NEGATIVE, VALUE_DP, averageAfter } from '../inventory/inventoryValueMath';
import {
  addsUncostedWindow, baselineIndex, openingOf, replayWithWindows, sortMovementsForValueReplay, type ItemValueRow, type SettleNew,
} from '../../utils/weightedAverageReplay';

/** The rows of an item without one error. */
export type ValueStep = (rows: readonly ItemValueRow[]) => readonly ItemValueRow[];

type Replay = ReturnType<typeof replayWithWindows>;

interface HistoryReplay {
  stock: Decimal;
  value: Decimal;
  /** Up to the last valuation baseline, and after it. */
  parts: readonly [Replay, Replay];
}

const NOTHING = { stock: new Decimal(0), value: new Decimal(0), average: new Decimal(0) };
/** Stock the movements explain (3 decimals). */
const QTY_TOLERANCE = '0.0005';

/**
 * Replays the whole history. Before the value ledger goods that came into stock below 0 set the average to
 * their own price, and the valuation baseline took what that settled; so the rows before the baseline settle
 * here, and the baseline carries only what is then left of it (`baseline`). Rows after it settled when a
 * settlement row says so.
 */
function replayHistory(rows: readonly ItemValueRow[], baseline: (before: Replay) => Decimal, settleNew?: SettleNew): HistoryReplay {
  const sorted = sortMovementsForValueReplay(rows);
  const at = baselineIndex(sorted);
  const before = replayWithWindows(sorted.slice(0, Math.max(at, 0)).map((r) => ({ ...r, settlesNegative: true })), NOTHING);
  const value = at < 0 ? before.value : before.value.plus(baseline(before));
  const after = replayWithWindows(sorted.slice(at + 1), { stock: before.stock, value, average: averageAfter(before.stock, value, before.average) }, settleNew);
  return { stock: after.stock, value: after.value, parts: [before, after] };
}

/** Null where the replay finds stock on hand below 0 value. */
function valued(replay: () => HistoryReplay): HistoryReplay | null {
  try {
    return replay();
  } catch (e) {
    if (e instanceof BusinessError && e.code === INVENTORY_VALUE_NEGATIVE) return null;
    throw e;
  }
}

export interface StockPortion {
  /** To be posted: + raises the stock value. */
  amount: Decimal;
  /** False when the movements do not add up to the stock on hand: an estimate. */
  explained: boolean;
}

/**
 * The correction for the error `step` takes out of `rows` (in processing order), on top of the errors `earlier` takes out: the amounts of
 * the errors of one item, worked out in the order they are posted in, add up to the whole correction. Null
 * when the replay cannot value the item: value below 0, or goods without a cost once the error is gone. An
 * earlier step it cannot value is left out.
 */
export function correctionInStock(
  rows: readonly ItemValueRow[], earlier: readonly ValueStep[], step: ValueStep, stockOnHand: Decimal.Value,
): StockPortion | null {
  const stock = new Decimal(stockOnHand);
  if (stock.lte(0)) return { amount: new Decimal(0), explained: true };
  const book = openingOf(rows.slice(0, baselineIndex(rows) + 1)).value;
  const now = valued(() => replayHistory(rows, (before) => book.minus(before.value)));
  if (!now || now.stock.lte(0)) return null;
  const baseline = book.minus(now.parts[0].value);
  const unitValue = (without: readonly ItemValueRow[]): Decimal | null => {
    const then = valued(() => replayHistory(without, () => baseline, { except: now.parts[1].unsettledInbound }));
    if (!then || then.stock.lte(0) || then.parts.some((part, i) => addsUncostedWindow(now.parts[i], part))) return null;
    return then.value.div(then.stock);
  };
  const base = earlier.reduce<{ rows: readonly ItemValueRow[]; unit: Decimal }>((left, s) => {
    const next = s(left.rows);
    const unit = unitValue(next);
    return unit ? { rows: next, unit } : left;
  }, { rows, unit: now.value.div(now.stock) });
  const unit = unitValue(step(base.rows));
  return unit && { amount: unit.minus(base.unit).times(stock).toDecimalPlaces(VALUE_DP), explained: now.stock.minus(stock).abs().lte(QTY_TOLERANCE) };
}

/** A settlement of the item's old COGS queue (e11-cogs-queue-legacy): `qty` at the average of that moment went from the stock value to COGS. */
export interface QueueSettlement {
  at: Date;
  qty: Decimal.Value;
  /** Its value row; null when it came to nothing. */
  movementId: string | null;
}

/** What `settlement` took to COGS of the error `step` takes out, with the sign of its correction. */
function settledPart(rows: readonly ItemValueRow[], step: ValueStep, { at, qty, movementId }: QueueSettlement): Decimal {
  const before = (all: readonly ItemValueRow[]) => all.filter((r) => r.createdAt < at && r.id !== movementId);
  return correctionInStock(before(rows), [], (all) => before(step(all)), qty)?.amount ?? new Decimal(0);
}

/**
 * `step` with the settlements made at the average the error leaves behind: their value rows are fixed amounts
 * to the replay, which would count the part that went to COGS as still in stock.
 */
export function withSettlements(step: ValueStep, settlements: readonly QueueSettlement[]): ValueStep {
  return settlements.reduce((inner, s, i): ValueStep => (rows) => [...inner(rows), {
    id: `settled:${i}`, movementNumber: '', movementType: 'Revaluation', quantity: 0, valueDelta: settledPart(rows, inner, s).neg(), createdAt: s.at, referenceType: null,
  }], step);
}

/** What each of the settlements took to COGS of the error, with the sign of its correction. */
export const settledParts = (rows: readonly ItemValueRow[], step: ValueStep, settlements: readonly QueueSettlement[]): Decimal[] =>
  settlements.map((s, i) => settledPart(rows, withSettlements(step, settlements.slice(0, i)), s));
