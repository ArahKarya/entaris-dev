// Shrinks the year-close baseline to the differences that are left after the repairs (plan step 11, PR-11.X1,
// question #16; run with scripts/repair/e1-close-baseline.ts --prune).
//
// A row is lowered to today's difference when that has the same sign and is smaller, and removed when it is
// 0. Nothing is ever raised or added, and rows of a closed year stay as they are. A difference that cannot be
// measured, changed sign, grew, or is still as large in a later open year is only reported.
//
// The same lowering runs by itself when the month lock moves forward and when a year closes
// (services/closeBaselineRatchet.ts); this repair run is for what the two do not reach.
//
// Baseline rows have no date and carry no money: no period guard and no journal, only the year inside a key.

import { Prisma } from '@prisma/client';
import type { ApprovedRow } from './repairApproval';
import {
  currentBaselineAmounts, sumOf, yearIdOf, type BaselineRow, type BaselineScope, type CurrentBaselineAmount, type Measured,
} from './baselineAmounts';
import { coversSmaller } from '../fiscalYearCloseTypes';
import { recordRepairItem, type RepairItemRecord } from './repairAudit';
import type { RepairStep } from './repairBatch';
import { rowFingerprint, type RepairClass, type RepairPlanRow, type Tx } from './repairPlan';
import type { UndoHandlers } from './repairUndo';

export { currentBaselineAmounts } from './baselineAmounts';

/** A baseline row as the audit trail keeps it. */
interface StoredRow {
  checkId: string;
  itemKey: string;
  fiscalYearId: string | null;
  amount: string;
  capturedAt: string;
  initialAmount: string | null;
  reason: string | null;
  approvedById: string | null;
  memoNumber: string | null;
}

export interface BaselineChange {
  row: StoredRow;
  /** The amount it is lowered to; null removes the row. */
  to: string | null;
}

/** The plan row of one item, with what an apply does to its baseline rows; its fingerprint covers them. */
interface PruneRow extends RepairPlanRow {
  checkId: string;
  changes: readonly BaselineChange[];
}

export const BASELINE_ENTITY = 'CloseCheckBaseline';

const toStored = (checkId: string, r: BaselineRow): StoredRow => ({
  checkId, itemKey: r.itemKey, fiscalYearId: r.fiscalYearId, amount: r.amount.toFixed(2), capturedAt: r.capturedAt.toISOString(),
  initialAmount: r.initialAmount?.toFixed(2) ?? null, reason: r.reason ?? null, approvedById: r.approvedById ?? null, memoNumber: r.memoNumber ?? null,
});

/**
 * New amount per row so that the rows add up to `current`, which has the sign of their sum and is smaller:
 * the newest row gives first, none beyond 0. Rows of the other sign give nothing.
 */
export function shareOut(rows: readonly BaselineRow[], current: Prisma.Decimal): Prisma.Decimal[] {
  const excess = sumOf(rows).minus(current);
  let left = excess.abs();
  return rows.map(({ amount }) => {
    if (amount.isZero() || amount.isNegative() !== excess.isNegative()) return amount;
    const given = Prisma.Decimal.min(left, amount.abs());
    left = left.minus(given);
    return amount.isNegative() ? amount.plus(given) : amount.minus(given);
  });
}

/** `to`: the new amount per row, null for a row that goes. */
type Outcome = { cls: RepairClass; action: 'lower' | 'remove' | 'keep'; cause?: string; to?: (Prisma.Decimal | null)[] };

const review = (cause: string): Outcome => ({ cls: 'review', action: 'keep', cause });

/** What happens to the rows of one item; null when the baseline already equals the difference. */
export function pruneOutcome(item: Measured & Pick<CurrentBaselineAmount, 'rows' | 'yearEnds'>): Outcome | null {
  const { rows, current, reason, listedAtZero, yearEnds } = item;
  if (reason !== null) return reason === 'closed-year' ? { cls: 'closed-year', action: 'keep', cause: reason } : review(reason);
  if (current.isZero() && !listedAtZero) return { cls: 'repair', action: 'remove', to: rows.map(() => null) };
  const baseline = sumOf(rows);
  const earliest = yearEnds?.[0]?.amount ?? current;
  if (current.equals(baseline)) return earliest.equals(baseline) ? null : review('later-year-larger');
  if (!baseline.isZero() && !current.isZero() && current.isNegative() !== baseline.isNegative()) return review('sign-changed');
  if (current.abs().gt(baseline.abs())) return review(earliest.abs().gt(baseline.abs()) ? 'grew' : 'later-year-larger');
  return { cls: 'repair', action: 'lower', to: shareOut(rows, current).map((amount) => (amount.isZero() && !listedAtZero ? null : amount)) };
}

/** Whether the check accepts the difference with the baseline as it is; null for a difference of 0 or one not measured. */
function coveredNow({ rows, current, listedAtZero }: CurrentBaselineAmount): 'yes' | 'no' | null {
  if (current === null || (current.isZero() && !listedAtZero)) return null;
  return coversSmaller(current, sumOf(rows)) ? 'yes' : 'no';
}

/** What an outcome does to the rows of an item. */
function changesOf({ checkId, rows }: CurrentBaselineAmount, { to }: Outcome): BaselineChange[] {
  return rows.flatMap((r, i): BaselineChange[] => {
    const amount = to?.[i];
    return amount === undefined || amount?.equals(r.amount) ? [] : [{ row: toStored(checkId, r), to: amount?.toFixed(2) ?? null }];
  });
}

/** The rows an item lets go down or away now; empty when it may not. */
export function loweringOf(item: CurrentBaselineAmount): BaselineChange[] {
  const outcome = pruneOutcome(item);
  return outcome?.cls === 'repair' ? changesOf(item, outcome) : [];
}

/** Names of the parties and accounts behind the keys. */
async function labelsOf(tx: Tx, items: readonly CurrentBaselineAmount[]): Promise<ReadonlyMap<string, string>> {
  const idsOf = (prefix: string): string[] =>
    items.flatMap((i) => i.rows).flatMap((r) => (r.itemKey.startsWith(prefix) ? [r.itemKey.slice(prefix.length)] : []));
  const parties = await tx.party.findMany({ where: { id: { in: idsOf('Party:') } }, select: { id: true, name: true } });
  const accounts = await tx.account.findMany({ where: { id: { in: idsOf('Account:') } }, select: { id: true, accountNumber: true, name: true } });
  return new Map([
    ...parties.map((p): [string, string] => [`Party:${p.id}`, p.name]),
    ...accounts.map((a): [string, string] => [`Account:${a.id}`, `${a.accountNumber} ${a.name}`]),
  ]);
}

function planRow(item: CurrentBaselineAmount, labels: ReadonlyMap<string, string>): PruneRow[] {
  const { checkId, rows, year, current, yearEnds = [] } = item;
  const outcome = pruneOutcome(item);
  if (!outcome) return [];
  const { cls, action, cause } = outcome;
  const changes = changesOf(item, outcome);
  const named = rows.flatMap((r) => labels.get(r.itemKey) ?? []).join(' + ') || null;
  const first = [...rows].sort((a, b) => (a.itemKey < b.itemKey ? -1 : 1))[0].itemKey;
  const facts = { rows: rows.map((r) => toStored(checkId, r)), current: current?.toFixed(2) ?? null, year: year?.id ?? null, changes };
  return [{
    // Encoded: a plan key holds no ':'.
    key: `${checkId}/${encodeURIComponent(first)}`,
    cls, action, cause, checkId, changes, fingerprint: rowFingerprint(cls, action, facts),
    fiscalYear: year?.name ?? null, yearClosed: year?.isClosed ?? false, originFiscalYear: null, originClosed: false, amount: sumOf(rows),
    detail: {
      document: first, party: first.startsWith('Party:') ? named : null, accounts: first.startsWith('Account:') ? named : null,
      current: facts.current, covered_now: coveredNow(item),
      year_ends: yearEnds.length > 1 ? yearEnds.map((e) => `${e.year.name} ${e.amount.toFixed(2)}`).join(', ') : null,
      changes: changes.map((c) => `${c.row.itemKey} ${c.row.amount} -> ${c.to ?? 'removed'}`).join(', ') || null,
    },
  }];
}

/** One row per item whose baseline differs from the difference it covers, or cannot be compared with it. */
export async function planBaselinePrune(tx: Tx, scope: BaselineScope = {}): Promise<PruneRow[]> {
  const items = await currentBaselineAmounts(tx, scope);
  const labels = await labelsOf(tx, items);
  return items.flatMap((item) => planRow(item, labels));
}

/** A row after its amount went down; it remembers what was first accepted. */
const lowered = (row: StoredRow, to: string): StoredRow => ({ ...row, amount: to, initialAmount: row.initialAmount ?? row.amount });

/** The batch gets back the row objects planBaselinePrune made. */
const pruneRow = ({ row }: ApprovedRow): PruneRow => row as PruneRow;

/**
 * Refuses a capture of checks the prune has written to. The capture itself refuses a check that has rows, but
 * the prune can remove the last one, and what differs since then is new.
 */
export async function assertNeverPruned(db: Tx, checkIds: readonly string[]): Promise<void> {
  const pruned: string[] = [];
  for (const checkId of checkIds) {
    if (await db.auditLog.findFirst({ where: { entityType: BASELINE_ENTITY, entityId: { startsWith: `${checkId}/` } }, select: { id: true } })) pruned.push(checkId);
  }
  if (pruned.length > 0) throw new Error(`The baseline of ${pruned.join(', ')} was captured before and pruned since; a check is captured once.`);
}

/** Holds every fiscal year open or closed as it is, which a year close waits for, and then the baseline rows. */
async function lockRows(tx: Tx, rows: readonly Pick<StoredRow, 'checkId' | 'itemKey'>[]): Promise<void> {
  await tx.$queryRaw`SELECT id FROM fiscal_years ORDER BY start_date FOR SHARE`;
  await tx.$queryRaw`
    SELECT b.item_key FROM close_check_baselines b
     WHERE (b.check_id, b.item_key) IN (SELECT * FROM unnest(${rows.map((r) => r.checkId)}::text[], ${rows.map((r) => r.itemKey)}::text[]))
     ORDER BY b.check_id, b.item_key FOR UPDATE`;
}

export async function applyBaselineChange(tx: Tx, { row, to }: BaselineChange): Promise<void> {
  const where = { checkId: row.checkId, itemKey: row.itemKey, amount: row.amount };
  const { count } = to === null
    ? await tx.closeCheckBaseline.deleteMany({ where })
    : await tx.closeCheckBaseline.updateMany({ where, data: { amount: to, initialAmount: lowered(row, to).initialAmount, loweredAt: new Date() } });
  if (count !== 1) throw new Error(`The baseline row ${row.checkId} ${row.itemKey} is not ${row.amount} any more`);
}

/** Writes the approved rows. `current` measures the whole check again, because another row may have joined the item. */
export function baselinePruneStep(scope: BaselineScope = {}): RepairStep {
  return {
    ledger: false,
    lock: (tx, items) => lockRows(tx, items.flatMap((i) => pruneRow(i).changes.map((c) => c.row))),
    current: async (tx, items) => {
      const checkIds = [...new Set(items.map((i) => pruneRow(i).checkId))];
      return new Map((await planBaselinePrune(tx, { ...scope, checkIds })).map((r) => [r.key, r.fingerprint]));
    },
    apply: async (tx, item, ctx) => {
      for (const change of pruneRow(item).changes) {
        const { row, to } = change;
        await applyBaselineChange(tx, change);
        await recordRepairItem(tx, ctx, {
          action: to === null ? 'remove' : 'lower', entityType: BASELINE_ENTITY, entityId: `${row.checkId}/${row.itemKey}`,
          before: row, after: to === null ? null : lowered(row, to), undo: { kind: 'restore-baseline', row },
        });
      }
    },
  };
}

const storedOf = (item: RepairItemRecord): StoredRow => item.before as StoredRow;

/** A row of a year that has closed since stays as the year was closed with it. */
async function assertOwnYearsOpen(tx: Tx, rows: readonly StoredRow[]): Promise<void> {
  const ids = rows.flatMap((r) => yearIdOf(r.checkId, r.itemKey) ?? []);
  const closed = await tx.fiscalYear.findMany({ where: { id: { in: ids }, isClosed: true }, select: { name: true } });
  if (closed.length > 0) throw new Error(`Undo refused: the baseline of a closed year is not changed: ${closed.map((y) => y.name).join(', ')}`);
}

export const baselinePruneUndo: UndoHandlers = {
  'restore-baseline': {
    periods: async () => [],
    lock: async (tx, items) => {
      await lockRows(tx, items.map(storedOf));
      await assertOwnYearsOpen(tx, items.map(storedOf));
    },
    current: async (tx, item) => {
      const { checkId, itemKey } = storedOf(item);
      const row = await tx.closeCheckBaseline.findUnique({ where: { checkId_itemKey: { checkId, itemKey } } });
      return row && toStored(checkId, row);
    },
    undo: async (tx, item) => {
      const { checkId, itemKey, fiscalYearId, amount, ...rest } = storedOf(item);
      await tx.closeCheckBaseline.upsert({
        where: { checkId_itemKey: { checkId, itemKey } }, update: { amount, ...rest, loweredAt: null }, create: { checkId, itemKey, fiscalYearId, amount, ...rest },
      });
    },
  },
};
