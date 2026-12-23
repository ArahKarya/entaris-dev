/**
 * Fixed asset register. Without `page` the endpoint returns the bare array of all assets
 * (exact status/category, newest first); with `page` it returns `{ data, total, page, limit }`.
 */
import { Prisma } from '@prisma/client';
import { ASSET_CANCELLED } from './assets/assetJournalLink';
import { ACQUISITION_SOURCES } from './assets/assetRegisterAsOf';
import { firstString, localDayRange, parseDateParam, type SortSpec } from '../utils/listQuery';

/** Stored statuses (plain strings): Cancelled = registration taken back (services/assets/fixedAssetRegistrationCancel.ts). */
export const FIXED_ASSET_STATUSES = ['Active', 'Disposed', ASSET_CANCELLED] as const;

export const FIXED_ASSET_SORT_FIELDS = [
  'createdAt',
  'assetNumber',
  'name',
  'category',
  'acquisitionDate',
  'acquisitionCost',
  'accumulatedDepreciation',
  'bookValue',
] as const;
export type FixedAssetSortField = (typeof FIXED_ASSET_SORT_FIELDS)[number];
/** Default order: newest record first. */
export const DEFAULT_FIXED_ASSET_SORT: SortSpec<FixedAssetSortField> = { field: 'createdAt', dir: 'desc' };

const STATUSES = new Set<string>(FIXED_ASSET_STATUSES);
const SOURCES = new Set<string>(ACQUISITION_SOURCES);

export type FixedAssetWhereResult =
  | { ok: true; where: Prisma.FixedAssetWhereInput }
  | { ok: false; error: string };

/**
 * Filters for the paged register:
 *   status               Active | Disposed | Cancelled
 *   acquisitionSource    ACQUISITION_SOURCES; LEGACY = still to be confirmed
 *   category             exact category name
 *   startDate/endDate    acquisition date (YYYY-MM-DD, business time zone)
 *   search               asset number, name or category (case-insensitive)
 */
export function buildFixedAssetWhere(query: Record<string, unknown>): FixedAssetWhereResult {
  const and: Prisma.FixedAssetWhereInput[] = [];

  const status = firstString(query.status);
  if (status) {
    if (!STATUSES.has(status)) return { ok: false, error: 'Status aset tidak dikenal.' };
    and.push({ status });
  }

  const acquisitionSource = firstString(query.acquisitionSource);
  if (acquisitionSource) {
    if (!SOURCES.has(acquisitionSource)) return { ok: false, error: 'Sumber perolehan aset tidak dikenal.' };
    and.push({ acquisitionSource });
  }

  const category = firstString(query.category);
  if (category) and.push({ category });

  const startDate = parseDateParam(query.startDate);
  const endDate = parseDateParam(query.endDate);
  if (startDate === null || endDate === null) {
    return { ok: false, error: 'Format tanggal harus YYYY-MM-DD.' };
  }
  if (startDate || endDate) {
    and.push({ acquisitionDate: { ...localDayRange(startDate, endDate) } });
  }

  const search = firstString(query.search);
  if (search) {
    and.push({
      OR: [
        { assetNumber: { contains: search, mode: 'insensitive' } },
        { name: { contains: search, mode: 'insensitive' } },
        { category: { contains: search, mode: 'insensitive' } },
      ],
    });
  }

  return { ok: true, where: and.length ? { AND: and } : {} };
}

/** Primary sort plus the asset number as a stable tie-breaker (rows never jump pages). */
export function fixedAssetOrderBy(
  sort: SortSpec<FixedAssetSortField>,
): Prisma.FixedAssetOrderByWithRelationInput[] {
  const { field, dir } = sort;
  if (field === 'assetNumber') return [{ assetNumber: dir }];
  return [{ [field]: dir }, { assetNumber: dir }];
}
