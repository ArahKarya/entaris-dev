// Shrinks the year-close baseline to the differences that are left after the repairs (plan step 11, PR-11.X1,
// question #16; run with scripts/repair/e1-close-baseline.ts --prune).
//
// A row is lowered to today's difference when that has the same sign and is smaller, and removed when it is
// 0. Nothing is ever raised or added, and rows of a closed year stay as they are. A difference that cannot be
// measured, changed sign or grew is only reported: the baseline does not cover it, or nobody can tell.
//
// Baseline rows have no date and carry no money: no period guard and no journal, only the year inside a key.

import { Prisma } from '@prisma/client';
import { closeChecks } from '../fiscalYearClose';
import type { ApprovedRow } from './repairApproval';
import { currentBaselineAmounts, yearIdOf, type BaselineRow, type BaselineScope, type CurrentBaselineAmount, type Measured } from './baselineAmounts';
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
}

interface Change {
  row: StoredRow;
  /** The amount it is lowered to; null removes the row. */
  to: string | null;
}

/** The plan row of one item, with what an apply does to its baseline rows; its fingerprint covers them. */
interface PruneRow extends RepairPlanRow {
  checkId: string;
  changes: readonly Change[];
}

const ZERO = new Prisma.Decimal(0);
const ENTITY = 'CloseCheckBaseline';

const sumOf = (rows: readonly BaselineRow[]): Prisma.Decimal => rows.reduce((sum, r) => sum.plus(r.amount), ZERO);

const toStored = (checkId: string, r: BaselineRow): StoredRow => ({
  checkId, itemKey: r.itemKey, fiscalYearId: r.fiscalYearId, amount: r.amount.toFixed(2), capturedAt: r.capturedAt.toISOString(),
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

type Outcome = { cls: RepairClass; action: 'lower' | 'remove' | 'keep'; cause?: string; to?: Prisma.Decimal[] };

/** What happens to the rows of one item; null when the baseline already equals the difference. */
export function pruneOutcome({ rows, current, reason }: Measured & Pick<CurrentBaselineAmount, 'rows'>): Outcome | null {
  if (reason !== null) return { cls: reason === 'closed-year' ? 'closed-year' : 'review', action: 'keep', cause: reason };
  if (current.isZero()) return { cls: 'repair', action: 'remove', to: rows.map(() => ZERO) };
  const baseline = sumOf(rows);
  if (current.equals(baseline)) return null;
  if (!baseline.isZero() && current.isNegative() !== baseline.isNegative()) return { cls: 'review', action: 'keep', cause: 'sign-changed' };
  return current.abs().gt(baseline.abs())
    ? { cls: 'review', action: 'keep', cause: 'grew' }
    : { cls: 'repair', action: 'lower', to: shareOut(rows, current) };
}

/** Whether the check accepts the difference with the baseline as it is; `ledger-balanced` and its like want the exact amount. */
function coveredNow({ checkId, rows, current }: CurrentBaselineAmount): string | null {
  if (current === null || current.isZero()) return null;
  const covers = closeChecks().find((c) => c.id === checkId)?.baselineCovers;
  return (covers ? covers(current, sumOf(rows)) : current.equals(sumOf(rows))) ? 'yes' : 'no';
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
  const { checkId, rows, year, current } = item;
  const outcome = pruneOutcome(item);
  if (!outcome) return [];
  const { cls, action, cause, to } = outcome;
  const changes = rows.flatMap((r, i): Change[] => {
    const amount = to?.[i] ?? r.amount;
    if (amount.equals(r.amount) && !(to && amount.isZero())) return [];
    return [{ row: toStored(checkId, r), to: amount.isZero() ? null : amount.toFixed(2) }];
  });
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

/** The batch gets back the row objects planBaselinePrune made. */
const pruneRow = ({ row }: ApprovedRow): PruneRow => row as PruneRow;

/**
 * Refuses a capture of checks the prune has written to. The capture itself refuses a check that has rows, but
 * the prune can remove the last one, and what differs since then is new.
 */
export async function assertNeverPruned(db: Tx, checkIds: readonly string[]): Promise<void> {
  const pruned: string[] = [];
  for (const checkId of checkIds) {
    if (await db.auditLog.findFirst({ where: { entityType: ENTITY, entityId: { startsWith: `${checkId}/` } }, select: { id: true } })) pruned.push(checkId);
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

async function applyChange(tx: Tx, { row, to }: Change): Promise<void> {
  const where = { checkId: row.checkId, itemKey: row.itemKey, amount: row.amount };
  const { count } = to === null
    ? await tx.closeCheckBaseline.deleteMany({ where })
    : await tx.closeCheckBaseline.updateMany({ where, data: { amount: to } });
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
        await applyChange(tx, change);
        await recordRepairItem(tx, ctx, {
          action: to === null ? 'remove' : 'lower', entityType: ENTITY, entityId: `${row.checkId}/${row.itemKey}`,
          before: row, after: to === null ? null : { ...row, amount: to }, undo: { kind: 'restore-baseline', row },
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
      const { checkId, itemKey, fiscalYearId, amount, capturedAt } = storedOf(item);
      await tx.closeCheckBaseline.upsert({
        where: { checkId_itemKey: { checkId, itemKey } }, update: { amount }, create: { checkId, itemKey, fiscalYearId, amount, capturedAt },
      });
    },
  },
};
