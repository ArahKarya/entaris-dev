// Creating a fixed asset together with its depreciation schedule (POST /fixed-assets and /import).
// Both writes run in the caller's transaction, so an asset without a schedule cannot be left behind.

import Decimal from 'decimal.js';
import type { Prisma } from '@prisma/client';
import { BusinessError } from '../../utils/errors';
import { businessDay } from '../../utils/periodGuard';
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
}

/** Business day of an acquisition date from a request; 400 for text that is not a calendar date. */
export function acquisitionDayOf(value: string): string {
  const instant = new Date(value);
  const day = Number.isNaN(instant.getTime()) ? null : businessDay(instant);
  // new Date('2026-02-31') rolls over to March instead of failing.
  if (!day || (/^\d{4}-\d{2}-\d{2}$/.test(value) && day !== value)) {
    throw new BusinessError('Tanggal akuisisi tidak valid.');
  }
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
