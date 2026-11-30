/**
 * Goods receipt (STT/BPB) list. Billing state is goods_receipts.billing_status (E5-R12); `status`
 * accepts Uninvoiced (own stock with something left to bill, partially billed included), Invoiced
 * (billed at least in part), CustomerOwned (never invoiced), Submitted (something left to bill, incl.
 * customer-owned), Cancelled, Draft. A partially billed STT is both Uninvoiced and Invoiced. Legacy
 * backfill STTs need `includeLegacy=true`.
 */
import { Prisma } from '@prisma/client';
import { firstString, localDayRange, parseDateParam, type SortSpec } from '../utils/listQuery';
import { receiptLineBillingView, type ReceiptLineBillingView } from './purchaseBilling';

export const GOODS_RECEIPT_SORT_FIELDS = ['date', 'sttNumber', 'supplier'] as const;
export type GoodsReceiptSortField = (typeof GOODS_RECEIPT_SORT_FIELDS)[number];
export const DEFAULT_GOODS_RECEIPT_SORT: SortSpec<GoodsReceiptSortField> = { field: 'date', dir: 'desc' };

export const GOODS_RECEIPT_STATUS_FILTERS = [
  'Uninvoiced',
  'Invoiced',
  'CustomerOwned',
  'Cancelled',
  'Draft',
  'Submitted',
] as const;
export type GoodsReceiptStatusFilter = (typeof GOODS_RECEIPT_STATUS_FILTERS)[number];

const STATUS_WHERE: Record<GoodsReceiptStatusFilter, Prisma.GoodsReceiptWhereInput> = {
  Uninvoiced: { status: 'Submitted', billingStatus: { not: 'Billed' }, isCustomerOwned: false },
  Invoiced: { status: 'Submitted', billingStatus: { not: 'Unbilled' } },
  CustomerOwned: { status: 'Submitted', isCustomerOwned: true },
  Cancelled: { status: 'Cancelled' },
  Draft: { status: 'Draft' },
  Submitted: { status: 'Submitted', billingStatus: { not: 'Billed' } },
};

export type GoodsReceiptWhereResult =
  | { ok: true; where: Prisma.GoodsReceiptWhereInput }
  | { ok: false; error: string };

export function buildGoodsReceiptWhere(query: Record<string, unknown>): GoodsReceiptWhereResult {
  let where: Prisma.GoodsReceiptWhereInput = {};

  const status = firstString(query.status);
  if (status) {
    if (!(GOODS_RECEIPT_STATUS_FILTERS as readonly string[]).includes(status)) {
      return { ok: false, error: 'Status STT tidak dikenal.' };
    }
    where = { ...STATUS_WHERE[status as GoodsReceiptStatusFilter] };
  }

  const partyId = firstString(query.partyId);
  if (partyId) where.partyId = partyId;

  const startDate = parseDateParam(query.startDate);
  const endDate = parseDateParam(query.endDate);
  if (startDate === null || endDate === null) {
    return { ok: false, error: 'Format tanggal harus YYYY-MM-DD.' };
  }
  if (startDate || endDate) {
    where.date = { ...localDayRange(startDate, endDate) };
  }

  const search = firstString(query.search);
  if (search) {
    where.OR = [
      { sttNumber: { contains: search, mode: 'insensitive' } },
      { supplier: { name: { contains: search, mode: 'insensitive' } } },
      { nomorMobil: { contains: search, mode: 'insensitive' } },
      { purchaseOrder: { poNumber: { contains: search, mode: 'insensitive' } } },
    ];
  }

  // Legacy backfill STTs clutter the list; real STTs only unless asked.
  if (firstString(query.includeLegacy) !== 'true') where.isLegacyBackfill = false;

  return { ok: true, where };
}

export function goodsReceiptOrderBy(
  sort: SortSpec<GoodsReceiptSortField>,
): Prisma.GoodsReceiptOrderByWithRelationInput[] {
  const { field, dir } = sort;
  const primary: Prisma.GoodsReceiptOrderByWithRelationInput =
    field === 'supplier' ? { supplier: { name: dir } } : { [field]: dir };
  // Stable tie-breaker so rows never jump between pages.
  return field === 'sttNumber' ? [primary] : [primary, { sttNumber: dir }];
}

type PendingLine = Parameters<typeof receiptLineBillingView>[0];

/** An STT of /pending whose lines carry their remainder. */
export type WithUnbilledLines<T extends { items: PendingLine[] }> = Omit<T, 'items'> & {
  items: Array<T['items'][number] & ReceiptLineBillingView>;
};

/**
 * An STT of /pending with its lines that still have something to bill, each with unbilledQty
 * (quantity − qtyInvoiced − qtyReturnedUnbilled) and billingStatus (E5-R12). A line of a Partial STT
 * that is billed in full is left out: billing it again is refused (PI_RECEIPT_LINE_BILLED).
 */
export function withUnbilledLines<T extends { items: PendingLine[] }>(stt: T): WithUnbilledLines<T> {
  const items = stt.items
    .map((line) => ({ ...line, ...receiptLineBillingView(line) }))
    .filter((line) => line.unbilledQty.gt(0));
  return { ...stt, items };
}
