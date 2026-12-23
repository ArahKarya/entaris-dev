// Creating a fixed asset together with its depreciation schedule: registerFixedAssetInTx
// (fixedAssetAcquisition.ts, POST /fixed-assets) and POST /fixed-assets/import. Both writes run in the
// caller's transaction, so an asset without a schedule cannot be left behind.

import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { businessDay } from '../../utils/periodGuard';
import type { AcquisitionSource } from './assetRegisterAsOf';
import { buildMonthlySchedule, firstDepreciationPeriod } from './monthlySchedule';

type Tx = Prisma.TransactionClient;

/** Error code: the salvage value is higher than the acquisition cost. */
export const SALVAGE_EXCEEDS_COST = 'SALVAGE_EXCEEDS_COST';

export interface FixedAssetInput {
  name: string;
  category: string;
  description?: string | null;
  acquisitionCost: number;
  usefulLifeMonths: number;
  salvageValue: number;
  assetAccountId: string;
  depreciationAccountId: string;
  accumulatedDepAccountId: string;
  gaAssetId?: string | null;
}

/** What the caller resolved for the asset. */
export interface FixedAssetContext {
  assetNumber: string;
  /** Acquisition business day, `YYYY-MM-DD` (acquisitionDayOf). */
  acquisitionDay: string;
  fiscalYearId: string;
  createdBy: string;
  /** Left out by the import: the asset is LEGACY, its cost not proven in the ledger. */
  acquisition?: { source: AcquisitionSource; journalEntryId: string | null };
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

/**
 * Creates the asset and one depreciation row per month from the month after the acquisition.
 * Rejects a salvage value above the cost (SALVAGE_EXCEEDS_COST), which would make the depreciation
 * negative; a salvage value equal to the cost gives an asset without a schedule. Posts no journal.
 */
export async function createFixedAssetInTx(
  tx: Tx,
  input: FixedAssetInput,
  ctx: FixedAssetContext,
): Promise<{ id: string; scheduleEntries: number }> {
  // Rounded as the columns store them, so the schedule adds up to the stored figures.
  const cost = new Decimal(input.acquisitionCost).toDecimalPlaces(2);
  const salvage = new Decimal(input.salvageValue).toDecimalPlaces(2);
  if (salvage.greaterThan(cost)) {
    throw new BusinessError('Nilai sisa tidak boleh melebihi harga perolehan.', SALVAGE_EXCEEDS_COST);
  }

  const { id } = await tx.fixedAsset.create({
    data: {
      assetNumber: ctx.assetNumber,
      name: input.name,
      category: input.category,
      description: input.description,
      acquisitionDate: new Date(`${ctx.acquisitionDay}T00:00:00.000Z`),
      acquisitionCost: cost,
      usefulLifeMonths: input.usefulLifeMonths,
      salvageValue: salvage,
      depreciationMethod: 'straight_line',
      bookValue: cost,
      assetAccountId: input.assetAccountId,
      depreciationAccountId: input.depreciationAccountId,
      accumulatedDepAccountId: input.accumulatedDepAccountId,
      gaAssetId: input.gaAssetId ?? null,
      acquisitionSource: ctx.acquisition?.source,
      acquisitionJournalEntryId: ctx.acquisition?.journalEntryId,
      fiscalYearId: ctx.fiscalYearId,
      createdBy: ctx.createdBy,
    },
    select: { id: true },
  });

  const schedule = buildMonthlySchedule({
    total: cost.minus(salvage),
    months: input.usefulLifeMonths,
    firstPeriod: firstDepreciationPeriod(ctx.acquisitionDay),
  });
  await tx.depreciationEntry.createMany({ data: schedule.map((row) => ({ fixedAssetId: id, ...row })) });
  return { id, scheduleEntries: schedule.length };
}
