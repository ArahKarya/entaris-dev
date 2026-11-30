import { describe, it, expect } from 'vitest';
import {
  buildPurchaseReturnWhere,
  DEFAULT_PURCHASE_RETURN_SORT,
  PURCHASE_RETURN_SORT_FIELDS,
  purchaseReturnOrderBy,
} from '../purchaseReturnList';
import { parseSort } from '../../utils/listQuery';

describe('buildPurchaseReturnWhere', () => {
  it('returns an empty filter by default', () => {
    expect(buildPurchaseReturnWhere({})).toEqual({ ok: true, where: {} });
  });

  it('builds status, Supplier, source, date range and search filters', () => {
    const r = buildPurchaseReturnWhere({
      status: 'Cancelled', partyId: 'p1', purchaseInvoiceId: 'pi1', goodsReceiptId: 'gr1',
      startDate: '2026-10-01', endDate: '2026-10-31', search: 'RB-2026',
    });
    expect(r).toEqual({
      ok: true,
      where: {
        status: 'Cancelled', partyId: 'p1', purchaseInvoiceId: 'pi1', goodsReceiptId: 'gr1',
        date: { gte: new Date('2026-09-30T17:00:00.000Z'), lt: new Date('2026-10-31T17:00:00.000Z') },
        OR: [
          { returnNumber: { contains: 'RB-2026', mode: 'insensitive' } },
          { supplier: { name: { contains: 'RB-2026', mode: 'insensitive' } } },
          { purchaseInvoice: { invoiceNumber: { contains: 'RB-2026', mode: 'insensitive' } } },
          { goodsReceipt: { sttNumber: { contains: 'RB-2026', mode: 'insensitive' } } },
        ],
      },
    });
  });

  it('rejects an unknown status and a malformed date', () => {
    expect(buildPurchaseReturnWhere({ status: 'Paid' })).toEqual({ ok: false, error: 'Status retur tidak dikenal.' });
    expect(buildPurchaseReturnWhere({ startDate: '01-10-2026' })).toEqual({ ok: false, error: 'Format tanggal harus YYYY-MM-DD.' });
  });
});

describe('purchaseReturnOrderBy', () => {
  it('defaults to newest first with the return number as tie-breaker', () => {
    const sort = parseSort(undefined, PURCHASE_RETURN_SORT_FIELDS, DEFAULT_PURCHASE_RETURN_SORT);
    expect(purchaseReturnOrderBy(sort)).toEqual([{ date: 'desc' }, { returnNumber: 'desc' }]);
  });

  it('sorts by Supplier name, and by return number alone', () => {
    expect(purchaseReturnOrderBy({ field: 'supplier', dir: 'asc' })).toEqual([{ supplier: { name: 'asc' } }, { returnNumber: 'asc' }]);
    expect(purchaseReturnOrderBy({ field: 'returnNumber', dir: 'asc' })).toEqual([{ returnNumber: 'asc' }]);
  });
});
