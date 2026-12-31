// Creating a fixed asset together with its depreciation schedule, for registerFixedAssetsInTx
// (fixedAssetAcquisition.ts: POST /fixed-assets and POST /fixed-assets/import). Both writes run in the
// caller's transaction, so an asset without a schedule cannot be left behind.

import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { businessDay } from '../../utils/periodGuard';
import type { AcquisitionSource } from './assetRegisterAsOf';
import {
  buildMonthlySchedule, depreciationStartOf, firstDepreciationPeriod, firstPeriodFrom, type DepreciationStart, type MonthlyScheduleRow,
} from './monthlySchedule';

type Tx = Prisma.TransactionClient;

/** Error code: the salvage value is higher than the acquisition cost. */
export const SALVAGE_EXCEEDS_COST = 'SALVAGE_EXCEEDS_COST';
/** Error code: the opening accumulated depreciation is higher than what the asset may be depreciated by. */
export const OPENING_ACCUMULATED_TOO_HIGH = 'OPENING_ACCUMULATED_TOO_HIGH';
/** Error code: something is left to depreciate, but no months to spread it over. */
export const OPENING_REMAINING_MONTHS_REQUIRED = 'OPENING_REMAINING_MONTHS_REQUIRED';

/** fixed_assets.depreciation_method: none = land and the like, without a schedule or depreciation accounts. */
export const DEPRECIATION_METHODS = ['straight_line', 'none'] as const;
export type DepreciationMethod = (typeof DEPRECIATION_METHODS)[number];

export interface FixedAssetInput {
  name: string;
  category: string;
  description?: string | null;
  acquisitionCost: number;
  /** Left out: straight_line. */
  depreciationMethod?: DepreciationMethod;
  /** Not used by method none, like the two depreciation accounts below. */
  usefulLifeMonths?: number | null;
  salvageValue: number;
  assetAccountId: string;
  depreciationAccountId?: string | null;
  accumulatedDepAccountId?: string | null;
  /** Left out: decided by the asset account when the asset is sold (disposalWarnings.ts). */
  isLandOrBuilding?: boolean | null;
  gaAssetId?: string | null;
}

/** Depreciation charged before the asset's own schedule starts (fixedAssetOpening.ts). */
export interface OpeningPosition {
  /** Accumulated depreciation up to the day before `asOf`. */
  accumulated: Decimal;
  /** opening_as_of, `YYYY-MM-DD`; the schedule starts in the first month whose 1st is on or after it. */
  asOf: string;
  /** Months left to depreciate from there. */
  months: number;
}

/** What the caller resolved for the asset. */
export interface FixedAssetContext {
  assetNumber: string;
  /** Acquisition business day, `YYYY-MM-DD` (acquisitionDayOf). */
  acquisitionDay: string;
  /** The rule of that day (loadDepreciationStart). */
  start: DepreciationStart;
  fiscalYearId: string;
  createdBy: string;
  /** Left out: a LEGACY row, its cost not proven in the ledger. No route creates one any more. */
  acquisition?: { source: AcquisitionSource; journalEntryId: string | null; purchaseInvoiceId?: string | null };
  opening?: OpeningPosition;
}

/** The rule for the first depreciated month of an asset acquired on each day, by the company's start date. */
export async function loadDepreciationStart(db: Pick<Tx, 'companySettings'>): Promise<(acquisitionDay: string) => DepreciationStart> {
  const company = await db.companySettings.findFirst({ where: { slug: 'default' }, select: { purchaseMonthDepreciationFrom: true } });
  const from = company?.purchaseMonthDepreciationFrom ? businessDay(company.purchaseMonthDepreciationFrom) : null;
  return (acquisitionDay) => depreciationStartOf(acquisitionDay, from);
}

/** Years an acquisition may fall in; anything else is a typing error (0206, 9999). */
const ACQUISITION_YEARS = { first: 1900, last: 2999 };

/**
 * Business day of an acquisition date from a request: `YYYY-MM-DD`, optionally with a time part. 400
 * for everything else: `new Date` reads 05/03/2026 as 3 May and rolls 31 February over into March, which
 * would shift the first depreciated month.
 */
export function acquisitionDayOf(value: string): string {
  const written = /^(\d{4}-\d{2}-\d{2})(?:T.+)?$/.exec(value)?.[1];
  const midnight = new Date(`${written}T00:00:00.000Z`);
  const instant = new Date(value);
  const isCalendarDay = !Number.isNaN(midnight.getTime()) && midnight.toISOString().slice(0, 10) === written;
  if (!isCalendarDay || Number.isNaN(instant.getTime())) throw new BusinessError('Tanggal akuisisi tidak valid.');

  const day = businessDay(instant);
  const year = Number(day.slice(0, 4));
  if (year < ACQUISITION_YEARS.first || year > ACQUISITION_YEARS.last) throw new BusinessError('Tanggal akuisisi tidak valid.');
  return day;
}

/** The two depreciation accounts, or null for method none, which has neither whatever the input says. */
export function depreciationAccountsOf(input: FixedAssetInput): { expenseId: string; accumulatedId: string } | null {
  if (input.depreciationMethod === 'none') return null;
  if (!input.depreciationAccountId || !input.accumulatedDepAccountId) {
    throw new BusinessError('Akun beban dan akun akumulasi penyusutan wajib dipilih, kecuali untuk aset tanpa penyusutan.');
  }
  return { expenseId: input.depreciationAccountId, accumulatedId: input.accumulatedDepAccountId };
}

/** Cost and salvage value, rounded as the columns store them so the schedule adds up to the stored figures. */
export function assetFigures(input: FixedAssetInput): { cost: Decimal; salvage: Decimal } {
  const cost = new Decimal(input.acquisitionCost).toDecimalPlaces(2);
  const salvage = new Decimal(input.salvageValue).toDecimalPlaces(2);
  if (salvage.greaterThan(cost)) {
    throw new BusinessError('Nilai sisa tidak boleh melebihi harga perolehan.', SALVAGE_EXCEEDS_COST);
  }
  return { cost, salvage };
}

/**
 * The asset's schedule: one row per month from the first month `start` gives, or from its opening
 * position, over what is left to depreciate. Empty when nothing is left (a salvage value equal to the
 * cost, a fully depreciated asset, method none). Rejects a salvage value above the cost, an opening
 * accumulated depreciation above cost less salvage, and an amount left without months to spread it over.
 */
export function assetSchedule(
  input: FixedAssetInput, { acquisitionDay, start, opening }: Pick<FixedAssetContext, 'acquisitionDay' | 'start' | 'opening'>,
): MonthlyScheduleRow[] {
  const { cost, salvage } = assetFigures(input);
  const depreciable = input.depreciationMethod === 'none' ? new Decimal(0) : cost.minus(salvage);
  const total = depreciable.minus(opening?.accumulated ?? 0);
  if (total.isNegative()) {
    throw new BusinessError(
      'Akumulasi penyusutan awal melebihi harga perolehan dikurangi nilai sisa. Aset tanpa penyusutan tidak punya akumulasi.',
      OPENING_ACCUMULATED_TOO_HIGH,
    );
  }
  if (total.isZero()) return [];
  const months = opening ? opening.months : input.usefulLifeMonths ?? 0;
  if (months < 1) {
    throw opening
      ? new BusinessError('Masih ada nilai yang belum disusutkan, jadi sisa umur dalam bulan wajib diisi.', OPENING_REMAINING_MONTHS_REQUIRED)
      : new BusinessError('Umur ekonomis (bulan) harus lebih dari 0.');
  }
  return buildMonthlySchedule({
    total,
    months,
    firstPeriod: opening ? firstPeriodFrom(opening.asOf) : firstDepreciationPeriod(acquisitionDay, start),
  });
}

/** Creates the asset and its depreciation rows (assetSchedule, with its refusals). Posts no journal. */
export async function createFixedAssetInTx(
  tx: Tx,
  input: FixedAssetInput,
  ctx: FixedAssetContext,
): Promise<{ id: string; scheduleEntries: number }> {
  const { cost, salvage } = assetFigures(input);
  const schedule = assetSchedule(input, ctx);
  const accounts = depreciationAccountsOf(input);
  const accumulated = ctx.opening?.accumulated ?? new Decimal(0);

  const { id } = await tx.fixedAsset.create({
    data: {
      assetNumber: ctx.assetNumber,
      name: input.name,
      category: input.category,
      description: input.description,
      acquisitionDate: new Date(`${ctx.acquisitionDay}T00:00:00.000Z`),
      acquisitionCost: cost,
      usefulLifeMonths: accounts ? input.usefulLifeMonths ?? 0 : 0,
      salvageValue: salvage,
      depreciationMethod: input.depreciationMethod ?? 'straight_line',
      depreciationStart: ctx.start,
      isLandOrBuilding: input.isLandOrBuilding ?? null,
      accumulatedDepreciation: accumulated,
      bookValue: cost.minus(accumulated),
      openingAccumulated: accumulated,
      openingAsOf: ctx.opening ? new Date(`${ctx.opening.asOf}T00:00:00.000Z`) : null,
      assetAccountId: input.assetAccountId,
      depreciationAccountId: accounts?.expenseId ?? null,
      accumulatedDepAccountId: accounts?.accumulatedId ?? null,
      gaAssetId: input.gaAssetId ?? null,
      acquisitionSource: ctx.acquisition?.source,
      acquisitionJournalEntryId: ctx.acquisition?.journalEntryId,
      acquisitionPurchaseInvoiceId: ctx.acquisition?.purchaseInvoiceId,
      fiscalYearId: ctx.fiscalYearId,
      createdBy: ctx.createdBy,
    },
    select: { id: true },
  });

  await tx.depreciationEntry.createMany({ data: schedule.map((row) => ({ fixedAssetId: id, ...row })) });
  return { id, scheduleEntries: schedule.length };
}
