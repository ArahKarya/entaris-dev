/** Shapes returned by /api/fixed-assets (Decimal columns arrive as strings). */

import type { VatTreatment } from '../purchase/purchase-vat';

export type Money = string | number;

export interface AccountRef {
  id?: string;
  accountNumber: string;
  name: string;
}

export interface JournalRef {
  id: string;
  entryNumber: string;
  date: string;
  status: string;
}

export interface DepreciationEntryRow {
  id: string;
  periodDate: string;
  amount: Money;
  isPosted: boolean;
  journalEntryId: string | null;
}

export interface FixedAssetRow {
  id: string;
  assetNumber: string;
  name: string;
  category: string;
  description: string | null;
  acquisitionDate: string;
  acquisitionCost: Money;
  usefulLifeMonths: number;
  salvageValue: Money;
  depreciationMethod: string;
  accumulatedDepreciation: Money;
  bookValue: Money;
  status: string;
  /** NEW_JOURNAL, LINK_JOURNAL, LINK_PI, OPENING or LEGACY (old asset, still to be confirmed). */
  acquisitionSource: string;
  /** Accumulated depreciation up to the day before openingAsOf, not charged by this asset's schedule. */
  openingAccumulated?: Money;
  openingAsOf?: string | null;
  /** Detail only; the journal that carries the cost, null for an old asset or an opening already in the ledger. */
  acquisitionJournalEntry?: JournalRef | null;
  /** Detail only; the invoice that journal belongs to (LINK_PI). */
  acquisitionPurchaseInvoice?: { id: string; invoiceNumber: string } | null;
  /** Price without PPN; null when the cost was entered without it. */
  purchasePrice?: Money | null;
  vatAmount?: Money;
  vatCredited?: Money;
  vatTreatment?: VatTreatment | null;
  /** The credited part of a shared PPN, as it was that day. */
  vatSharePct?: Money | null;
  disposalDate?: string | null;
  /** Without VAT. */
  disposalAmount?: Money | null;
  disposalKind?: string | null;
  disposalNotes?: string | null;
  /** Where the proof of the disposal is. */
  disposalProof?: string | null;
  /** NEXT_MONTH or PURCHASE_MONTH: the first depreciated month, fixed at registration. */
  depreciationStart?: string;
  /** null = not known; the asset account then decides. */
  isLandOrBuilding?: boolean | null;
  /** Detail only (GET /:id); null for an asset disposed of before disposals were posted. */
  disposalJournalEntry?: JournalRef | null;
  proceedsAccount?: AccountRef | null;
  buyerParty?: { id: string; name: string } | null;
  assetAccount: AccountRef;
  /** Both null when depreciationMethod is 'none' (land). */
  depreciationAccount: AccountRef | null;
  accumulatedDepAccount: AccountRef | null;
  user?: { fullName: string } | null;
  depreciationEntries?: DepreciationEntryRow[];
  /** Linked EAM asset (GaAsset), one fixed asset per EAM asset. */
  gaAssetId?: string | null;
  gaAsset?: { id: string; code: string; name: string } | null;
}

export interface CoaOption {
  id: string;
  accountNumber: string;
  name: string;
  isGroup?: boolean;
}

/** GET /fixed-assets/summary/by-category (active assets only). */
export interface CategorySummaryRow {
  category: string;
  count: number;
  total_cost: number;
  total_accumulated: number;
  total_book_value: number;
}

export interface BulkPreviewItem {
  assetNumber: string;
  name: string;
  category: string;
  amount: number;
  periodDate: string;
}

/** POST /fixed-assets/depreciate-bulk (dry run or posting). */
export interface BulkDepreciationResponse {
  posted: number;
  totalAmount: number;
  jeNumbers?: string[];
  skipped?: number;
  message?: string;
  dryRun?: boolean;
  items?: BulkPreviewItem[];
}

/** One single-period posting waiting for confirmation. */
export interface DepreciationPostTarget {
  assetId: string;
  assetName: string;
  assetNumber: string;
  entryId: string;
  periodDate: string;
  amount: number;
  depAccount: string;
  accumAccount: string;
}

export const ACTIVE_STATUS = 'Active';

export const FIXED_ASSET_ENDPOINT = '/fixed-assets';
/** Register filters kept in the URL (each is also an API param). */
export const FIXED_ASSET_FILTER_KEYS = ['status', 'acquisitionSource', 'category', 'startDate', 'endDate'] as const;
export type FixedAssetFilterKey = (typeof FIXED_ASSET_FILTER_KEYS)[number];
