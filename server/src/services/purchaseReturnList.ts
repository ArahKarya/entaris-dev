/**
 * Query building for the purchase return list (GET /api/purchase/returns, E5-R15).
 * Pure helpers so filter/sort parsing is unit-tested without a database (pattern of salesReturnList.ts).
 */
import { Prisma } from '@prisma/client';
import { firstString, parseDateParam, type SortSpec, localDayRange } from '../utils/listQuery';

/** PurchaseReturn.status (DocumentStatus); the submit writes Submitted, the cancel Cancelled. */
export const PURCHASE_RETURN_STATUSES = ['Draft', 'Submitted', 'Cancelled'] as const;
type PurchaseReturnStatus = (typeof PURCHASE_RETURN_STATUSES)[number];

export const PURCHASE_RETURN_SORT_FIELDS = ['date', 'returnNumber', 'supplier'] as const;
export type PurchaseReturnSortField = (typeof PURCHASE_RETURN_SORT_FIELDS)[number];
export const DEFAULT_PURCHASE_RETURN_SORT: SortSpec<PurchaseReturnSortField> = { field: 'date', dir: 'desc' };

const STATUSES = new Set<string>(PURCHASE_RETURN_STATUSES);

export type PurchaseReturnWhereResult =
  | { ok: true; where: Prisma.PurchaseReturnWhereInput }
  | { ok: false; error: string };

/**
 * Filters: status, partyId, purchaseInvoiceId, goodsReceiptId, startDate/endDate (YYYY-MM-DD),
 * search (return number / Supplier name / Invoice number / STT number).
 */
export function buildPurchaseReturnWhere(query: Record<string, unknown>): PurchaseReturnWhereResult {
  const where: Prisma.PurchaseReturnWhereInput = {};

  const status = firstString(query.status);
  if (status) {
    if (!STATUSES.has(status)) return { ok: false, error: 'Status retur tidak dikenal.' };
    where.status = status as PurchaseReturnStatus;
  }

  const partyId = firstString(query.partyId);
  if (partyId) where.partyId = partyId;
  const purchaseInvoiceId = firstString(query.purchaseInvoiceId);
  if (purchaseInvoiceId) where.purchaseInvoiceId = purchaseInvoiceId;
  const goodsReceiptId = firstString(query.goodsReceiptId);
  if (goodsReceiptId) where.goodsReceiptId = goodsReceiptId;

  const startDate = parseDateParam(query.startDate);
  const endDate = parseDateParam(query.endDate);
  if (startDate === null || endDate === null) {
    return { ok: false, error: 'Format tanggal harus YYYY-MM-DD.' };
  }
  if (startDate || endDate) where.date = { ...localDayRange(startDate, endDate) };

  const search = firstString(query.search);
  if (search) {
    where.OR = [
      { returnNumber: { contains: search, mode: 'insensitive' } },
      { supplier: { name: { contains: search, mode: 'insensitive' } } },
      { purchaseInvoice: { invoiceNumber: { contains: search, mode: 'insensitive' } } },
      { goodsReceipt: { sttNumber: { contains: search, mode: 'insensitive' } } },
    ];
  }

  return { ok: true, where };
}

export function purchaseReturnOrderBy(
  sort: SortSpec<PurchaseReturnSortField>,
): Prisma.PurchaseReturnOrderByWithRelationInput[] {
  const { field, dir } = sort;
  const primary: Prisma.PurchaseReturnOrderByWithRelationInput =
    field === 'supplier' ? { supplier: { name: dir } } : { [field]: dir };
  // Stable tie-breaker so rows never jump between pages.
  return field === 'returnNumber' ? [primary] : [primary, { returnNumber: dir }];
}
