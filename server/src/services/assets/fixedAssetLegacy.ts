// Confirming a LEGACY asset (E8-R4, plan step 10 §2.4, question #4, PR-10.A4c). Such an asset was
// registered before acquisition sources existed: nothing proves that its cost is in the ledger, and the
// depreciation from before the cut-over date is usually missing from the register, so disposing of it
// would book a gain or loss that is wrong by that much. A holder of journal.control confirms it as:
//   OPENING       owned before the cut-over date. The ledger holds its cost and accumulated depreciation;
//                 the caller says how much of the latter is not in the asset's own posted months;
//   LINK_JOURNAL  bought after it: a journal that debits the asset account is linked, as in
//                 fixedAssetAcquisition.ts, with the same decision about months of closed years.
// Neither posts the cost. Posted months are never touched: what is left to depreciate is spread over the
// months that are not posted, so the last month stays the same. The old figures go to the audit trail.
//
// Several assets are confirmed all or nothing. Lock order (§2.4): fixed_assets rows by id, linked journals
// by id, fiscal years, DEP numbers of the arrears, all accounts, company settings. The openings are checked
// and written first; every linked asset then sees what all of them took. The balances they are checked against
// are read once per account, and the arrears of a list are limited, so 500 assets fit in one transaction.

import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { businessDayOf } from '../../utils/businessDate';
import { reserveDocumentNumbers } from '../../utils/documentNumber';
import { BusinessError } from '../../utils/errors';
import { businessDay, fiscalYearRange } from '../../utils/periodGuard';
import { lockAccounts } from '../coa/accountStructure';
import { FIXED_ASSET_NOT_ACTIVE } from '../fixedAssetDepreciationCancel';
import { mappedAccount } from '../systemAccounts';
import {
  ACQUISITION_JOURNAL_TOO_LATE, acquisitionInputOf, assertAssetAccounts, assertClosedMonthsInput, claimLinkedJournal, postLateMonths, type AcquisitionInput,
} from './fixedAssetAcquisition';
import { OPENING_ACCUMULATED_TOO_HIGH, OPENING_REMAINING_MONTHS_REQUIRED, SALVAGE_EXCEEDS_COST } from './fixedAssetCreate';
import {
  assertInLedger, assertLinkedCostUnclaimed, CLOSED_MONTHS_NOT_APPLICABLE, closedMonthsOf, openingOfClosedMonths, planArrears,
  resolveOpeningDay, rupiah, settleOpeningDay, undecidedMonthsError, type ArrearsMonth,
} from './fixedAssetOpening';
import { buildMonthlySchedule, firstDepreciationPeriod, firstPeriodFrom, spreadAmounts, type MonthlyScheduleRow } from './monthlySchedule';

type Tx = Prisma.TransactionClient;

/** Error code: the asset has an acquisition source already, so there is nothing to confirm. */
export const ASSET_NOT_LEGACY = 'ASSET_NOT_LEGACY';
/** Error code: an amount is left to depreciate, but the asset has no unposted month to take it. */
export const LEGACY_SCHEDULE_MISSING = 'LEGACY_SCHEDULE_MISSING';
/** Error code: the closed months to catch up in one list are more than MAX_LIST_ARREARS. */
export const CONFIRM_LIST_TOO_LARGE = 'CONFIRM_LIST_TOO_LARGE';
/** Closed months one list may catch up; each is a journal of its own, and the accounts stay locked meanwhile. */
export const MAX_LIST_ARREARS = 600;
/** Audit action of a confirmation; the old source, figures and unposted months are in its old values. */
export const CONFIRM_LEGACY_ASSET_ACTION = 'CONFIRM_LEGACY_ASSET';

/** The sources a LEGACY asset can be confirmed as. */
export const CONFIRMATION_SOURCES = ['OPENING', 'LINK_JOURNAL'] as const;

export type ConfirmLegacyInput =
  /** openingAccumulated: up to the day before the opening day, without the months this asset has posted itself. */
  | Pick<Extract<AcquisitionInput, { source: 'OPENING' }>, 'source' | 'openingAccumulated' | 'remainingMonths'>
  | Extract<AcquisitionInput, { source: 'LINK_JOURNAL' }>;

/** The confirmation a request asks for; refuses missing and unused fields like a registration does. */
export function confirmLegacyInputOf(
  body: Omit<Parameters<typeof acquisitionInputOf>[0], 'acquisitionSource'> & { acquisitionSource: (typeof CONFIRMATION_SOURCES)[number] },
): ConfirmLegacyInput {
  // acquisitionInputOf answers with the source it is given.
  return acquisitionInputOf(body) as ConfirmLegacyInput;
}

export interface ConfirmLegacyOptions {
  /** Accept an asset disposed of without a journal (the catch-up of old disposals, step 11). No API route sets it. */
  allowDisposed?: boolean;
  /** Decides the day arrears are posted on. */
  now?: Date;
}

export interface ConfirmedAsset {
  id: string;
  assetNumber: string;
  acquisitionSource: ConfirmLegacyInput['source'];
  openingAccumulated: number;
  /** `YYYY-MM-DD`; null for a linked asset without an opening position. */
  openingAsOf: string | null;
  accumulatedDepreciation: number;
  bookValue: number;
  /** Months of the schedule still to be posted. */
  unpostedMonths: number;
}

const money = (value: { toString(): string }): Decimal => new Decimal(value.toString());
const sumOf = (rows: ReadonlyArray<{ amount: Decimal }>): Decimal => rows.reduce((sum, r) => sum.plus(r.amount), new Decimal(0));
/** The most that rounding each of `months` can add up to. */
const roundingOf = (months: number): Decimal => new Decimal('0.01').times(months);

// ---- the schedule after a confirmation ----

export interface ScheduleEntry extends MonthlyScheduleRow {
  id: string;
  isPosted: boolean;
}

export interface ScheduleChange {
  /** Entries to delete: before the opening day, or with nothing left to depreciate in them. */
  dropped: string[];
  /** Unposted entries with the amount they get. */
  kept: Array<{ id: string; amount: Decimal }>;
  /** New entries, only when no unposted month was left and the caller said how many remain. */
  added: MonthlyScheduleRow[];
}

/**
 * Spreads `total` less the opening and the posted months over the unposted entries from the opening day
 * on (pure). Schedules made before E8-R2 rounded every month, so the months behind the posted and the opening
 * figure may add up to a cent each less than they should, and the posted ones to a cent each more; that
 * much is not treated as an amount left over or missing.
 */
export function respreadSchedule(input: {
  /** Cost less salvage value. */
  total: Decimal;
  opening: { accumulated: Decimal; asOf: string } | null;
  entries: readonly ScheduleEntry[];
  /** Posted depreciation the ledger holds (entries whose journal is active). */
  posted: Decimal;
  remainingMonths?: number;
}): ScheduleChange {
  const { total, opening, entries, posted, remainingMonths = 0 } = input;
  const unposted = entries.filter((e) => !e.isPosted);
  const open = unposted.filter((e) => opening === null || businessDay(e.periodDate) >= opening.asOf);
  const accumulated = opening?.accumulated ?? new Decimal(0);
  const exact = total.minus(accumulated).minus(posted);
  const isRounding = exact.isNegative()
    ? exact.negated().lessThanOrEqualTo(roundingOf(entries.length - unposted.length))
    : open.length === 0 && exact.lessThanOrEqualTo(roundingOf(entries.length));
  const left = isRounding ? new Decimal(0) : exact;
  if (left.isNegative()) {
    throw new BusinessError(
      `Akumulasi awal Rp ${rupiah(accumulated)} ditambah penyusutan yang sudah diposting Rp ${rupiah(posted)} melebihi harga perolehan dikurangi nilai sisa (Rp ${rupiah(total)}). Isi akumulasi awal tanpa bulan yang sudah diposting dari jadwal aset ini.`,
      OPENING_ACCUMULATED_TOO_HIGH,
    );
  }
  if (remainingMonths > 0 && (open.length > 0 || left.isZero())) {
    throw new BusinessError(
      `remainingMonths tidak berlaku: nilai yang belum disusutkan dibagi ke ${open.length} bulan jadwal aset ini yang belum diposting.`,
      CLOSED_MONTHS_NOT_APPLICABLE,
    );
  }

  if (open.length > 0 || left.isZero()) {
    const amounts = spreadAmounts(left, open.length);
    const kept = open.map((e, i) => ({ id: e.id, amount: amounts[i] })).filter((e) => !e.amount.isZero());
    const stays = new Set(kept.map((e) => e.id));
    return { dropped: unposted.filter((e) => !stays.has(e.id)).map((e) => e.id), kept, added: [] };
  }
  if (!opening) {
    throw new BusinessError(
      `Masih ada Rp ${rupiah(left)} yang belum disusutkan, tetapi jadwal aset ini tidak punya bulan yang belum diposting. Batalkan pendaftaran aset ini, lalu daftarkan ulang.`,
      LEGACY_SCHEDULE_MISSING,
    );
  }
  if (remainingMonths < 1) {
    throw new BusinessError('Masih ada nilai yang belum disusutkan, jadi sisa umur dalam bulan wajib diisi.', OPENING_REMAINING_MONTHS_REQUIRED);
  }
  const last = entries.filter((e) => e.isPosted).at(-1);
  const [fromOpening, afterPosted] = [firstPeriodFrom(opening.asOf), last ? firstDepreciationPeriod(businessDay(last.periodDate)) : ''];
  const added = buildMonthlySchedule({ total: left, months: remainingMonths, firstPeriod: afterPosted > fromOpening ? afterPosted : fromOpening });
  return { dropped: unposted.map((e) => e.id), kept: [], added: added.map((row) => ({ ...row, seq: row.seq + (last?.seq ?? 0) })) };
}

/**
 * What the closed months of an old schedule charged when the caller does not say (pure): their total, without
 * the cents that rounding each of the `months` behind it put above `left`, the amount still to be depreciated.
 */
export function closedMonthsCharge(closed: ReadonlyArray<{ amount: Decimal }>, left: Decimal, months: number): Decimal {
  const charged = sumOf(closed);
  const isRounding = charged.greaterThan(left) && charged.minus(left).lessThanOrEqualTo(roundingOf(months));
  return isRounding ? Decimal.max(left, 0) : charged;
}

/**
 * The last day the purchase journal of a registered asset may carry; null without a limit (pure). The
 * register counts the asset from that day, so depreciation charged earlier is in the ledger only. Normally
 * the first charge is therefore the limit: the asset can be registered again with a later acquisition date.
 * With a month posted in a closed year it cannot, because that posting can no longer be cancelled. Its journal
 * may be later then, up to the end of the first year still open (`openYearEnds`) from that charge on, so that
 * register and ledger agree on every year end that is still to be checked.
 */
export function lastLinkDay(firstCharge: string, isPostedInClosedYear: boolean, openYearEnds: readonly string[]): string | null {
  if (!isPostedInClosedYear) return firstCharge;
  return openYearEnds.filter((end) => end >= firstCharge).sort()[0] ?? null;
}

// ---- planning one asset ----

const LEGACY_INCLUDE = {
  depreciationEntries: { orderBy: { seq: 'asc' }, include: { journalEntry: { select: { date: true, status: true, fiscalYear: { select: { isClosed: true } } } } } },
} as const satisfies Prisma.FixedAssetInclude;
type LegacyAsset = Prisma.FixedAssetGetPayload<{ include: typeof LEGACY_INCLUDE }>;

interface ConfirmationPlan {
  asset: LegacyAsset;
  source: ConfirmLegacyInput['source'];
  journalId: string | null;
  /** fixed_assets.fiscal_year_id. */
  fiscalYearId: string;
  opening: { accumulated: Decimal; asOf: string } | null;
  posted: Decimal;
  schedule: ScheduleChange;
  /** Closed months to catch up once the asset is confirmed. */
  arrears: ArrearsMonth[];
  /**
   * What must hold in the ledger, checked once the accounts are locked. `balances` is shared by the
   * assets of one call (assertInLedger).
   */
  checkLedger: (balances: Map<string, Decimal>) => Promise<void>;
}

/** The two depreciation accounts of a stored asset; null when it has none (method none). */
const depreciationAccounts = (a: LegacyAsset) =>
  (a.depreciationAccountId && a.accumulatedDepAccountId ? { expenseId: a.depreciationAccountId, accumulatedId: a.accumulatedDepAccountId } : null);

function assertConfirmable(asset: LegacyAsset, allowDisposed: boolean): void {
  const isOldDisposal = asset.status === 'Disposed' && asset.disposalJournalEntryId === null;
  if (asset.status !== 'Active' && !(allowDisposed && isOldDisposal)) {
    throw new BusinessError('Aset ini tidak aktif lagi, jadi perolehannya tidak bisa dipastikan.', FIXED_ASSET_NOT_ACTIVE);
  }
  if (asset.acquisitionSource !== 'LEGACY') {
    throw new BusinessError('Perolehan aset ini sudah pasti. Muat ulang halaman.', ASSET_NOT_LEGACY);
  }
  if (asset.salvageValue.greaterThan(asset.acquisitionCost)) {
    throw new BusinessError(
      'Nilai sisa aset ini melebihi harga perolehannya. Batalkan pendaftaran aset ini, lalu daftarkan ulang dengan nilai yang benar.',
      SALVAGE_EXCEEDS_COST,
    );
  }
}

type Decided = Pick<ConfirmationPlan, 'fiscalYearId' | 'opening' | 'arrears' | 'checkLedger'>;

async function decideOpening(
  tx: Tx, asset: LegacyAsset, input: Extract<ConfirmLegacyInput, { source: 'OPENING' }>, actorId: string,
): Promise<Decided> {
  const { day, fiscalYear } = await resolveOpeningDay(tx, businessDay(asset.acquisitionDate), true);
  const opening = { accumulated: new Decimal(input.openingAccumulated).toDecimalPlaces(2), asOf: day };
  return {
    fiscalYearId: fiscalYear.id,
    opening,
    arrears: [],
    checkLedger: async (balances) => {
      await settleOpeningDay(tx, day, actorId);
      const claim = { asOf: day, ignoreUnconfirmedLegacy: true, balances };
      await assertInLedger(tx, asset.assetAccountId, 'COST', money(asset.acquisitionCost), claim);
      if (asset.accumulatedDepAccountId) await assertInLedger(tx, asset.accumulatedDepAccountId, 'ACCUM', opening.accumulated, claim);
    },
  };
}

/** Refuses a purchase journal dated after lastLinkDay, with the way out that is left. */
async function assertJournalInTime(tx: Tx, asset: LegacyAsset, { entryNumber, journalDay }: { entryNumber: string; journalDay: string }): Promise<void> {
  const [firstCharge] = asset.depreciationEntries
    .map((e) => (e.isPosted && e.journalEntry ? businessDayOf(e.journalEntry.date) : businessDay(e.periodDate)))
    .sort();
  if (firstCharge === undefined || journalDay <= firstCharge) return;
  const isPostedInClosedYear = asset.depreciationEntries.some((e) => e.isPosted && e.journalEntry?.fiscalYear.isClosed === true);
  const openYearEnds = (await tx.fiscalYear.findMany({ where: { isClosed: false } })).map((y) => fiscalYearRange(y).endDay);
  const lastDay = lastLinkDay(firstCharge, isPostedInClosedYear, openYearEnds);
  if (lastDay === null || journalDay <= lastDay) return;
  throw new BusinessError(
    isPostedInClosedYear
      ? `Jurnal ${entryNumber} bertanggal ${journalDay}, padahal aset ini sudah disusutkan sejak ${firstCharge}. Penyusutan di tahun tertutup tidak bisa dibatalkan lagi, jadi catat ulang pembeliannya dengan jurnal bertanggal paling lambat ${lastDay}, lalu tautkan jurnal itu.`
      : `Jurnal ${entryNumber} bertanggal ${journalDay}, sesudah penyusutan pertama aset ini (${firstCharge}). Batalkan posting penyusutannya dan pendaftaran aset ini, lalu daftarkan ulang dengan tanggal perolehan di bulan jurnal itu.`,
    ACQUISITION_JOURNAL_TOO_LATE,
  );
}

async function decideLink(
  tx: Tx,
  asset: LegacyAsset,
  entries: readonly ScheduleEntry[],
  input: Extract<ConfirmLegacyInput, { source: 'LINK_JOURNAL' }>,
  ctx: { now: Date; alsoClaimed: Decimal; left: Decimal },
): Promise<Decided> {
  const cost = money(asset.acquisitionCost);
  const { fiscalYear, ...journal } = await claimLinkedJournal(tx, {
    journalEntryId: input.journalEntryId, assetAccountId: asset.assetAccountId, cost, date: asset.acquisitionDate,
    firstEntryDay: null, alsoClaimed: ctx.alsoClaimed,
  });
  await assertJournalInTime(tx, asset, journal);
  // Months after an old disposal are never charged, so they are not decided either.
  const disposedOn = asset.disposalDate ? businessDay(asset.disposalDate) : null;
  const closed = await closedMonthsOf(tx, entries.filter((e) => !e.isPosted && (disposedOn === null || businessDay(e.periodDate) <= disposedOn)));
  assertClosedMonthsInput(input, closed.length > 0);
  if (closed.length > 0 && !input.closedMonths) throw undecidedMonthsError(closed);

  const opening = input.closedMonths === 'IN_OPENING'
    ? openingOfClosedMonths(closed, asset.usefulLifeMonths, {
      accumulated: input.openingAccumulated === undefined
        ? closedMonthsCharge(closed, ctx.left, closed.length + entries.filter((e) => e.isPosted).length)
        : new Decimal(input.openingAccumulated).toDecimalPlaces(2),
    })
    : null;
  return {
    fiscalYearId: fiscalYear.id,
    opening,
    arrears: input.closedMonths === 'ARREARS' ? await planArrears(tx, closed, ctx.now) : [],
    checkLedger: async (balances) => {
      await assertLinkedCostUnclaimed(tx, asset.assetAccountId, cost, journal.journalDay, balances);
      if (opening && asset.accumulatedDepAccountId) {
        await assertInLedger(tx, asset.accumulatedDepAccountId, 'ACCUM', opening.accumulated, { asOf: opening.asOf, ignoreUnconfirmedLegacy: true, balances });
      }
    },
  };
}

async function planConfirmation(
  tx: Tx, asset: LegacyAsset, input: ConfirmLegacyInput, ctx: { actorId: string; now: Date; allowDisposed: boolean; alsoClaimed: Decimal },
): Promise<ConfirmationPlan> {
  assertConfirmable(asset, ctx.allowDisposed);
  const entries = asset.depreciationEntries.map((e) => ({ id: e.id, seq: e.seq, periodDate: e.periodDate, amount: money(e.amount), isPosted: e.isPosted }));
  const active = new Set(asset.depreciationEntries.filter((e) => e.isPosted && e.journalEntry && e.journalEntry.status !== 'Cancelled').map((e) => e.id));
  const posted = sumOf(entries.filter((e) => active.has(e.id)));
  const total = asset.depreciationMethod === 'none' ? new Decimal(0) : money(asset.acquisitionCost).minus(money(asset.salvageValue));
  const decided = input.source === 'OPENING'
    ? await decideOpening(tx, asset, input, ctx.actorId)
    : await decideLink(tx, asset, entries, input, { ...ctx, left: total.minus(posted) });
  return {
    ...decided,
    asset,
    source: input.source,
    journalId: input.source === 'LINK_JOURNAL' ? input.journalEntryId : null,
    posted,
    schedule: respreadSchedule({ total, opening: decided.opening, entries, posted, remainingMonths: input.remainingMonths }),
  };
}

// ---- writing ----

async function applySchedule(tx: Tx, assetId: string, { dropped, kept, added }: ScheduleChange): Promise<void> {
  await tx.depreciationEntry.deleteMany({ where: { id: { in: dropped } } });
  // Two amounts at most: the monthly one and the last month's.
  for (const amount of new Set(kept.map((e) => e.amount.toFixed(2)))) {
    await tx.depreciationEntry.updateMany({
      where: { id: { in: kept.filter((e) => e.amount.toFixed(2) === amount).map((e) => e.id) } },
      data: { amount },
    });
  }
  await tx.depreciationEntry.createMany({ data: added.map((row) => ({ fixedAssetId: assetId, ...row })) });
}

async function auditConfirmation(tx: Tx, plan: ConfirmationPlan, actorId: string, after: Prisma.InputJsonObject): Promise<void> {
  const { asset } = plan;
  await tx.auditLog.create({
    data: {
      userId: actorId,
      action: CONFIRM_LEGACY_ASSET_ACTION,
      entityType: 'fixed-assets',
      entityId: asset.id,
      oldValues: {
        acquisitionSource: asset.acquisitionSource,
        openingAccumulated: asset.openingAccumulated.toFixed(2),
        accumulatedDepreciation: asset.accumulatedDepreciation.toFixed(2),
        bookValue: asset.bookValue.toFixed(2),
        fiscalYearId: asset.fiscalYearId,
        unpostedMonths: asset.depreciationEntries.filter((e) => !e.isPosted)
          .map((e) => ({ seq: e.seq, period: businessDay(e.periodDate).slice(0, 7), amount: e.amount.toFixed(2) })),
      },
      newValues: { ...after, acquisitionJournalEntryId: plan.journalId, fiscalYearId: plan.fiscalYearId, arrears: plan.arrears.length },
    },
  });
}

interface ApplyContext {
  actorId: string;
  now: Date;
  allowDisposed: boolean;
  /** Read or checked once for all the assets of one call. */
  balances: Map<string, Decimal>;
  checkedAccounts: Set<string>;
}

/** Checks the ledger and stores one confirmation; the accounts are locked. */
async function applyConfirmation(
  tx: Tx, plan: ConfirmationPlan, ctx: ApplyContext,
): Promise<ConfirmedAsset> {
  const { asset, opening } = plan;
  const accountIds = [asset.assetAccountId, asset.depreciationAccountId, asset.accumulatedDepAccountId].join();
  if (!ctx.checkedAccounts.has(accountIds)) await assertAssetAccounts(tx, asset.assetAccountId, depreciationAccounts(asset));
  ctx.checkedAccounts.add(accountIds);
  await plan.checkLedger(ctx.balances);

  await applySchedule(tx, asset.id, plan.schedule);
  const openingAccumulated = opening?.accumulated ?? new Decimal(0);
  const accumulated = openingAccumulated.plus(plan.posted);
  await tx.fixedAsset.update({
    where: { id: asset.id },
    data: {
      acquisitionSource: plan.source,
      acquisitionJournalEntryId: plan.journalId,
      openingAccumulated,
      openingAsOf: opening ? new Date(`${opening.asOf}T00:00:00.000Z`) : null,
      accumulatedDepreciation: accumulated,
      bookValue: money(asset.acquisitionCost).minus(accumulated),
      fiscalYearId: plan.fiscalYearId,
    },
  });
  if (plan.arrears.length > 0) await postLateMonths(tx, asset.id, plan.arrears, ctx.actorId, ctx.now, { allowDisposed: ctx.allowDisposed });

  const stored = await tx.fixedAsset.findUniqueOrThrow({
    where: { id: asset.id },
    select: { accumulatedDepreciation: true, bookValue: true, _count: { select: { depreciationEntries: { where: { isPosted: false } } } } },
  });
  const confirmed = {
    acquisitionSource: plan.source,
    openingAccumulated: openingAccumulated.toNumber(),
    openingAsOf: opening?.asOf ?? null,
    accumulatedDepreciation: Number(stored.accumulatedDepreciation),
    bookValue: Number(stored.bookValue),
    unpostedMonths: stored._count.depreciationEntries,
  };
  await auditConfirmation(tx, plan, ctx.actorId, confirmed);
  return { id: asset.id, assetNumber: asset.assetNumber, ...confirmed };
}

// ---- entry points ----

/**
 * Confirms several LEGACY assets, all or none (see the header). With more than one, an error names the
 * row and the asset it is about.
 */
export async function confirmLegacyAssetsInTx(
  tx: Tx,
  rows: ReadonlyArray<{ assetId: string; input: ConfirmLegacyInput }>,
  actorId: string,
  { allowDisposed = false, now = new Date() }: ConfirmLegacyOptions = {},
): Promise<ConfirmedAsset[]> {
  const ids = [...new Set(rows.map((r) => r.assetId))].sort();
  if (ids.length !== rows.length) throw new BusinessError('Satu aset hanya boleh muncul sekali di daftar.');
  await tx.$queryRaw`SELECT id FROM fixed_assets WHERE id = ANY(${ids}::text[]) ORDER BY id FOR UPDATE`;
  const assets = new Map((await tx.fixedAsset.findMany({ where: { id: { in: ids } }, include: LEGACY_INCLUDE })).map((a) => [a.id, a]));
  const journalIds = rows.flatMap(({ input }) => (input.source === 'LINK_JOURNAL' ? [input.journalEntryId] : []));
  await tx.$queryRaw`SELECT id FROM journal_entries WHERE id = ANY(${journalIds}::text[]) ORDER BY id FOR UPDATE`;

  const inRow = async <T>(index: number, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (rows.length === 1 || !(error instanceof BusinessError)) throw error;
      const { assetId } = rows[index];
      throw new BusinessError(`Aset ke-${index + 1} (${assets.get(assetId)?.assetNumber ?? assetId}): ${error.message}`, error.code, error.status);
    }
  };

  const plans: ConfirmationPlan[] = [];
  for (const [index, { assetId, input }] of rows.entries()) {
    plans.push(await inRow(index, async () => {
      const asset = assets.get(assetId);
      if (!asset) throw new BusinessError('Aset tidak ditemukan.');
      const alsoClaimed = plans
        .filter((p) => p.journalId !== null && input.source === 'LINK_JOURNAL' && p.journalId === input.journalEntryId && p.asset.assetAccountId === asset.assetAccountId)
        .reduce((sum, p) => sum.plus(money(p.asset.acquisitionCost)), new Decimal(0));
      return planConfirmation(tx, asset, input, { actorId, now, allowDisposed, alsoClaimed });
    }));
    if (rows.length > 1 && plans.reduce((months, p) => months + p.arrears.length, 0) > MAX_LIST_ARREARS) {
      throw new BusinessError(
        `Daftar ini menyusulkan lebih dari ${MAX_LIST_ARREARS} bulan penyusutan sekaligus. Bagi menjadi beberapa daftar yang lebih kecil.`,
        CONFIRM_LIST_TOO_LARGE,
      );
    }
  }

  // postDepreciationArrearsInTx takes these numbers again when it posts; asking here takes the series before the accounts.
  const arrears = plans.flatMap((p) => p.arrears);
  await reserveDocumentNumbers(tx, arrears.map(({ day }) => ({ prefix: 'DEP' as const, date: day, count: 1 })));
  const retained = arrears.some((m) => m.counter === 'RETAINED_EARNINGS') ? await mappedAccount(tx, 'RETAINED_EARNINGS') : null;
  await lockAccounts(tx, [
    ...plans.flatMap(({ asset }) => [asset.assetAccountId, asset.depreciationAccountId, asset.accumulatedDepAccountId]), retained?.id,
  ]);

  const ctx: ApplyContext = { actorId, now, allowDisposed, balances: new Map(), checkedAccounts: new Set() };
  const confirmed = new Map<string, ConfirmedAsset>();
  for (const source of CONFIRMATION_SOURCES) {
    for (const [index, plan] of plans.entries()) {
      if (plan.source === source) confirmed.set(plan.asset.id, await inRow(index, () => applyConfirmation(tx, plan, ctx)));
    }
  }
  return rows.map(({ assetId }) => confirmed.get(assetId)!);
}

/** Confirms one LEGACY asset. Step 11 calls it with `allowDisposed` before it posts an old disposal. */
export async function confirmLegacyAssetInTx(
  tx: Tx, assetId: string, input: ConfirmLegacyInput, actorId: string, options: ConfirmLegacyOptions = {},
): Promise<ConfirmedAsset> {
  const [confirmed] = await confirmLegacyAssetsInTx(tx, [{ assetId, input }], actorId, options);
  return confirmed;
}
