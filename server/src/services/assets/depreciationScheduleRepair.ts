// Core of scripts/repair/e10-depreciation-schedule.ts (E8-R2, plan step 10 PR-10.A8): schedules written
// before PR-10.A2. The old code moved the acquisition date month by month without clamping the day, so an
// asset acquired on the 29th-31st skipped the short months and doubled the next one (31 January: Mar,
// Mar, May, May), the last row did not take the rounding rest, and salvage = cost left rows of 0 that no
// journal can carry and that block the year-end close.
//
// Per Active asset, only on entries that are not posted: the month that belongs to the entry's seq, the
// rounding rest on the last one, and rows of 0 removed; then the asset's accumulated depreciation
// (opening + posted entries with an active journal) and book value. Posted entries keep their month and
// amount; one may exchange its seq with the unposted entry of the same month. Months of a closed fiscal
// year, months without one and disposed assets are only reported. No journal is written or changed.

import type { Prisma, PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { businessDay, fiscalYearRange } from '../../utils/periodGuard';
import { firstDepreciationPeriod, type DepreciationStart } from './monthlySchedule';

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaClient;

export const DEPRECIATION_SCHEDULE_REPAIR = 'e10-depreciation-schedule';

/** What --apply writes. */
export const SCHEDULE_REPAIR_CHANGES = [
  'swap-seq', 'shift-month', 'fix-rounding', 'delete-zero', 'recompute-accumulated', 'recompute-book-value',
] as const;
/** What is only listed for the accountant. */
export const SCHEDULE_REPAIR_REPORTS = [
  'double-month', 'closed-year', 'missing-year', 'total-differs', 'unknown-schedule', 'salvage-above-cost', 'posted-without-journal',
  'disposed-asset',
] as const;
export type ScheduleRepairAction = (typeof SCHEDULE_REPAIR_CHANGES)[number] | (typeof SCHEDULE_REPAIR_REPORTS)[number];

export interface ScheduleRepairRow {
  assetId: string;
  assetNumber: string;
  assetName: string;
  action: ScheduleRepairAction;
  entryId: string | null;
  /** Number of the entry before the repair. */
  seq: number | null;
  /** Business day of the entry's month, an amount with 2 decimals, or a seq (swap-seq). */
  from: string | null;
  /** What --apply writes; in a report row, what would be expected. */
  to: string | null;
  detail: string;
}

export const isScheduleRepairChange = (row: ScheduleRepairRow): boolean =>
  (SCHEDULE_REPAIR_CHANGES as readonly string[]).includes(row.action);

const assetSelect = {
  id: true, assetNumber: true, name: true, status: true, acquisitionDate: true, acquisitionCost: true, salvageValue: true,
  usefulLifeMonths: true, depreciationMethod: true, depreciationStart: true, accumulatedDepreciation: true, bookValue: true,
  openingAccumulated: true, openingAsOf: true,
  depreciationEntries: {
    orderBy: { seq: 'asc' },
    select: { id: true, seq: true, periodDate: true, amount: true, isPosted: true, journalEntry: { select: { status: true } } },
  },
} satisfies Prisma.FixedAssetSelect;
/** An asset with its schedule in seq order. */
export type ScheduleRepairAsset = Prisma.FixedAssetGetPayload<{ select: typeof assetSelect }>;
type Entry = ScheduleRepairAsset['depreciationEntries'][number];

/** Months counted from year 0, so that they can be added up and compared. */
const monthIndex = (day: string): number => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
const monthStart = (index: number): string => `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}-01`;
const entryMonth = (e: Entry): number => monthIndex(businessDay(e.periodDate));
const dec = (v: { toString(): string }): Decimal => new Decimal(v.toString());

/** The asset's own rule for its first month (CHECK on fixed_assets.depreciation_start). */
const startOf = (asset: ScheduleRepairAsset): DepreciationStart => (asset.depreciationStart === 'PURCHASE_MONTH' ? 'PURCHASE_MONTH' : 'NEXT_MONTH');

/** Month the old code gave entry `seq`: the acquisition day `seq` months later, rolled over in a short month. */
function oldMonth(acquisitionDay: string, seq: number): number {
  const [year, month, day] = acquisitionDay.split('-').map(Number);
  return monthIndex(new Date(Date.UTC(year, month - 1 + seq, day)).toISOString());
}

/**
 * Number per entry id. Two entries of one month were numbered by id (backfill of 10.A2), so chance
 * decided which one belongs to the skipped month before it. A posted entry cannot move: it takes the
 * later number and leaves the earlier one to the unposted entry.
 */
function scheduleNumbers(entries: readonly Entry[]): Map<string, number> {
  const swapped = entries.flatMap((e, i): Array<[string, number]> => {
    const next = entries.at(i + 1);
    return next && e.isPosted && !next.isPosted && entryMonth(e) === entryMonth(next) ? [[e.id, next.seq], [next.id, e.seq]] : [];
  });
  return new Map([...entries.map((e): [string, number] => [e.id, e.seq]), ...swapped]);
}

/** Where an entry belongs: its number and its month. */
interface Place { seq: number; month: number }

/**
 * Right place per entry id, or null when the months follow neither the old nor the new rule. A schedule
 * with one entry per month from another first month (an opening asset) is right as it is. No entry
 * moves to before opening_as_of: those months are in opening_accumulated. The old code never wrote a
 * schedule that starts in the purchase month, so its months are no reason to move one.
 */
function rightPlaces(asset: ScheduleRepairAsset): Map<string, Place> | null {
  const entries = asset.depreciationEntries;
  const acquired = businessDay(asset.acquisitionDate);
  const first = monthIndex(firstDepreciationPeriod(acquired, startOf(asset)));
  const opening = asset.openingAsOf ? businessDay(asset.openingAsOf) : '';
  const right = (seq: number): number => first + seq - 1;
  if (entries.every((e) => entryMonth(e) === right(e.seq) || (startOf(asset) === 'NEXT_MONTH' && entryMonth(e) === oldMonth(acquired, e.seq)))) {
    const numbers = scheduleNumbers(entries);
    return new Map(entries.map((e) => {
      const seq = numbers.get(e.id) ?? e.seq;
      return [e.id, { seq, month: monthStart(right(seq)) < opening ? entryMonth(e) : right(seq) }];
    }));
  }
  const oneAMonth = new Set(entries.map((e) => entryMonth(e) - e.seq)).size === 1;
  return oneAMonth ? new Map(entries.map((e) => [e.id, { seq: e.seq, month: entryMonth(e) }])) : null;
}

/** Collects the rows of one asset. */
type Add = (action: ScheduleRepairAction, detail: string, over?: { entry?: Entry; from?: string; to?: string }) => void;
/** State of the fiscal year that holds a business day; `none` when no year does. */
export type YearStateOf = (day: string) => 'open' | 'closed' | 'none';

/** Amount per entry after the rounding rest went to the last unposted one; reports a larger difference. */
function planAmounts(asset: ScheduleRepairAsset, isFrozen: (e: Entry) => boolean, add: Add): Map<string, Decimal> {
  const amounts = new Map(asset.depreciationEntries.map((e) => [e.id, dec(e.amount)]));
  const total = dec(asset.acquisitionCost).sub(dec(asset.salvageValue)).sub(dec(asset.openingAccumulated));
  const sum = [...amounts.values()].reduce((s, a) => s.add(a), new Decimal(0));
  const rest = total.sub(sum);
  if (rest.isZero()) return amounts;

  const last = asset.depreciationEntries.filter((e) => !e.isPosted).at(-1);
  // Every old row was rounded by at most half a cent.
  const isRounding = rest.abs().lte(new Decimal('0.005').times(asset.usefulLifeMonths));
  const corrected = last ? dec(last.amount).add(rest) : null;
  if (!last || !corrected || !isRounding || corrected.isNegative() || isFrozen(last)) {
    add('total-differs', `schedule adds up to ${sum.toFixed(2)}, cost less salvage and opening accumulated is ${total.toFixed(2)}`,
      { from: sum.toFixed(2), to: total.toFixed(2) });
    return amounts;
  }
  add('fix-rounding', `rounding rest of ${rest.toFixed(2)} on the last unposted entry`, { entry: last, from: dec(last.amount).toFixed(2), to: corrected.toFixed(2) });
  return new Map([...amounts, [last.id, corrected]]);
}

/** An unposted entry to its right month. When that month is the number of a posted entry, the two exchange numbers first. */
function planShift(asset: ScheduleRepairAsset, entry: Entry, place: Place, add: Add): void {
  const holder = asset.depreciationEntries.find((e) => e.seq === place.seq);
  if (holder && holder.id !== entry.id) {
    const swap = (e: Entry, to: number): void =>
      add('swap-seq', `${e.isPosted ? 'posted' : 'not posted'}, exchanges its number within the month`, { entry: e, from: String(e.seq), to: String(to) });
    swap(holder, entry.seq);
    swap(entry, holder.seq);
  }
  add('shift-month', `month ${place.seq} of the schedule`, { entry, from: businessDay(entry.periodDate), to: monthStart(place.month) });
}

/** Months, amounts and rows of 0 of one schedule. */
function planEntries(asset: ScheduleRepairAsset, yearStateOf: YearStateOf, add: Add): void {
  const places = rightPlaces(asset);
  if (!places) add('unknown-schedule', 'the months follow neither the old nor the current rule; months not changed');
  const placeOf = (e: Entry): Place => places?.get(e.id) ?? { seq: e.seq, month: entryMonth(e) };
  const yearNow = (e: Entry) => yearStateOf(businessDay(e.periodDate));
  const yearRight = (e: Entry) => yearStateOf(monthStart(placeOf(e).month));
  /** Unposted, but in (or belonging to) a closed year: reported, never changed. */
  const isFrozen = (e: Entry): boolean => !e.isPosted && (yearNow(e) === 'closed' || yearRight(e) === 'closed');
  /**
   * Unposted, in an open year, but belonging to a month without a fiscal year, where no posting could
   * reach it: its month stays. Future months, where neither has a year yet, do move.
   */
  const isStranded = (e: Entry): boolean => !e.isPosted && yearNow(e) === 'open' && yearRight(e) === 'none';

  const amounts = planAmounts(asset, isFrozen, add);
  const byMonth = new Map<number, Entry[]>();
  for (const e of asset.depreciationEntries) {
    const day = businessDay(e.periodDate);
    const place = placeOf(e);
    const shift = { entry: e, from: day, to: monthStart(place.month) };
    const canChange = !e.isPosted && !isFrozen(e);
    if (canChange && amounts.get(e.id)?.isZero()) {
      add('delete-zero', 'entry of 0.00', { entry: e, from: day });
      continue;
    }
    if (isFrozen(e)) add('closed-year', `not posted, ${dec(e.amount).toFixed(2)}, in a closed fiscal year`, shift);
    else if (isStranded(e)) add('missing-year', `not posted, ${dec(e.amount).toFixed(2)}, its month has no fiscal year`, shift);
    const moves = canChange && !isStranded(e) && place.month !== entryMonth(e);
    if (moves) planShift(asset, e, place, add);
    const month = moves ? place.month : entryMonth(e);
    byMonth.set(month, [...(byMonth.get(month) ?? []), e]);
  }
  for (const [month, group] of byMonth) {
    if (group.length < 2) continue;
    const list = group.map((e) => `${e.seq} (${e.isPosted ? 'posted' : 'not posted'})`).join(', ');
    add('double-month', `${group.length} entries stay in this month: ${list}`, { from: monthStart(month) });
  }
}

/** accumulated_depreciation = opening + posted entries with an active journal; book_value = cost less that. */
function planBalances(asset: ScheduleRepairAsset, add: Add): void {
  const posted = asset.depreciationEntries.filter((e) => e.isPosted);
  const isLive = (e: Entry): boolean => e.journalEntry !== null && e.journalEntry.status !== 'Cancelled';
  for (const e of posted.filter((p) => !isLive(p))) {
    add('posted-without-journal', `marked posted, ${dec(e.amount).toFixed(2)}, journal missing or cancelled`, { entry: e, from: businessDay(e.periodDate) });
  }
  const accumulated = posted.filter(isLive).reduce((s, e) => s.add(dec(e.amount)), dec(asset.openingAccumulated));
  const bookValue = dec(asset.acquisitionCost).sub(accumulated);
  const compare = (action: ScheduleRepairAction, stored: Decimal, expected: Decimal, detail: string): void => {
    if (!stored.eq(expected)) add(action, detail, { from: stored.toFixed(2), to: expected.toFixed(2) });
  };
  compare('recompute-accumulated', dec(asset.accumulatedDepreciation), accumulated, 'opening accumulated plus posted entries');
  compare('recompute-book-value', dec(asset.bookValue), bookValue, 'cost less accumulated depreciation');
}

/** Changes and findings of one asset (pure). A disposed asset gives one row that names its findings. */
export function planAssetScheduleRepair(asset: ScheduleRepairAsset, yearStateOf: YearStateOf): ScheduleRepairRow[] {
  const rows: ScheduleRepairRow[] = [];
  const add: Add = (action, detail, { entry, from = null, to = null }: { entry?: Entry; from?: string | null; to?: string | null } = {}) => {
    rows.push({
      assetId: asset.id, assetNumber: asset.assetNumber, assetName: asset.name, action,
      entryId: entry?.id ?? null, seq: entry?.seq ?? null, from, to, detail,
    });
  };
  if (dec(asset.salvageValue).gt(dec(asset.acquisitionCost))) {
    // The schedule is negative, and the CHECK on salvage_value refuses any update of the row.
    add('salvage-above-cost', 'salvage value above cost: correct the asset first; nothing changed',
      { from: dec(asset.salvageValue).toFixed(2), to: dec(asset.acquisitionCost).toFixed(2) });
    return rows;
  }
  if (asset.depreciationMethod === 'straight_line') planEntries(asset, yearStateOf, add);
  planBalances(asset, add);
  if (asset.status === 'Active') return rows;

  // Unposted months of a disposed asset are never posted, so a closed or missing year says nothing here.
  const found = rows.splice(0).filter((r) => r.action !== 'closed-year' && r.action !== 'missing-year');
  if (found.length > 0) add('disposed-asset', `not repaired: ${[...new Set(found.map((r) => r.action))].join(', ')}`);
  return rows;
}

/** Read-only: every change and finding, by asset number and schedule order. `assetIds` limits it to those assets. */
export async function planDepreciationScheduleRepair(db: Db, opts: { assetIds?: readonly string[] } = {}): Promise<ScheduleRepairRow[]> {
  const years = (await db.fiscalYear.findMany({ select: { startDate: true, endDate: true, isClosed: true } }))
    .map((y) => ({ ...fiscalYearRange(y), isClosed: y.isClosed }));
  const assets = await db.fixedAsset.findMany({
    where: { status: { in: ['Active', 'Disposed'] }, ...(opts.assetIds ? { id: { in: [...opts.assetIds] } } : {}) },
    select: assetSelect,
    orderBy: { assetNumber: 'asc' },
  });
  const yearStateOf: YearStateOf = (day) => {
    const found = years.filter((y) => y.startDay <= day && day <= y.endDay);
    if (found.length === 0) return 'none';
    return found.some((y) => y.isClosed) ? 'closed' : 'open';
  };
  return assets.flatMap((a) => planAssetScheduleRepair(a, yearStateOf));
}

/** Exchanges the numbers of the swap rows, by way of the negative numbers because (asset, seq) is unique. */
async function writeSwaps(tx: Tx, rows: readonly ScheduleRepairRow[]): Promise<void> {
  const swaps = rows.filter((r) => r.action === 'swap-seq');
  for (const sign of [-1, 1]) {
    for (const r of swaps) await tx.depreciationEntry.update({ where: { id: r.entryId ?? '' }, data: { seq: sign * Number(r.to) } });
  }
}

/** Writes one change row other than a swap. The caller holds the asset row, so a posting cannot run in between. */
async function writeChange(tx: Tx, row: ScheduleRepairRow): Promise<void> {
  const entry = { id: row.entryId ?? '', isPosted: false };
  switch (row.action) {
    case 'shift-month':
      await tx.depreciationEntry.updateMany({ where: entry, data: { periodDate: new Date(`${row.to}T00:00:00.000Z`) } });
      return;
    case 'fix-rounding':
      await tx.depreciationEntry.updateMany({ where: entry, data: { amount: row.to ?? undefined } });
      return;
    case 'delete-zero':
      await tx.depreciationEntry.deleteMany({ where: entry });
      return;
    case 'recompute-accumulated':
      await tx.fixedAsset.update({ where: { id: row.assetId }, data: { accumulatedDepreciation: row.to ?? undefined } });
      return;
    case 'recompute-book-value':
      await tx.fixedAsset.update({ where: { id: row.assetId }, data: { bookValue: row.to ?? undefined } });
      return;
    default: // swaps are written by writeSwaps, report rows never
  }
}

export interface ScheduleRepairResult {
  approvedBy: string;
  /** Asset ids that were changed. */
  applied: string[];
  /** Asset numbers whose changes are no longer the planned ones (posted, disposed, year closed meanwhile). */
  skipped: string[];
}

/**
 * Writes the change rows of `plan`, all or nothing per asset. Locks the assets, then the fiscal years (a
 * posting and a year close both wait), plans again and skips an asset whose changes differ from the
 * approved ones. One audit row per asset (via 'repair') keeps the old and new values and the approver;
 * its user is the asset's creator, since a script has no user of its own.
 */
export async function applyDepreciationScheduleRepair(
  tx: Tx, plan: readonly ScheduleRepairRow[], approvedBy: string,
): Promise<ScheduleRepairResult> {
  const name = approvedBy.trim();
  if (!name) throw new Error('--apply needs --approved-by "<accountant name>"');
  const byAsset = (rows: readonly ScheduleRepairRow[]): Map<string, ScheduleRepairRow[]> => {
    const out = new Map<string, ScheduleRepairRow[]>();
    for (const r of rows.filter(isScheduleRepairChange)) out.set(r.assetId, [...(out.get(r.assetId) ?? []), r]);
    return out;
  };
  const approved = byAsset(plan);
  if (approved.size === 0) return { approvedBy: name, applied: [], skipped: [] };

  const assetIds = [...approved.keys()];
  const owners = await tx.$queryRaw<Array<{ id: string; created_by: string }>>`
    SELECT id, created_by FROM fixed_assets WHERE id = ANY(${assetIds}) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM fiscal_years ORDER BY id FOR SHARE`;
  const ownerOf = new Map(owners.map((o) => [o.id, o.created_by]));
  const current = byAsset(await planDepreciationScheduleRepair(tx, { assetIds }));

  const applied: string[] = [];
  const skipped: string[] = [];
  for (const [assetId, changes] of approved) {
    const userId = ownerOf.get(assetId);
    if (!userId || JSON.stringify(current.get(assetId)) !== JSON.stringify(changes)) {
      skipped.push(changes[0].assetNumber);
      continue;
    }
    await writeSwaps(tx, changes);
    for (const row of changes) await writeChange(tx, row);
    const values = (side: 'from' | 'to') => changes.map((r) => ({ action: r.action, entryId: r.entryId, seq: r.seq, value: r[side] }));
    await tx.auditLog.create({
      data: {
        userId, action: DEPRECIATION_SCHEDULE_REPAIR, entityType: 'FixedAsset', entityId: assetId,
        oldValues: { changes: values('from') },
        newValues: { changes: values('to'), approvedBy: name },
        via: 'repair', viaMeta: { script: DEPRECIATION_SCHEDULE_REPAIR, approvedBy: name },
      },
    });
    applied.push(assetId);
  }
  return { approvedBy: name, applied, skipped };
}
