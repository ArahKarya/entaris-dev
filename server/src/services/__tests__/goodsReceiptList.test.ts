import { describe, it, expect } from 'vitest';
import {
  buildGoodsReceiptWhere,
  DEFAULT_GOODS_RECEIPT_SORT,
  GOODS_RECEIPT_SORT_FIELDS,
  goodsReceiptOrderBy,
  withUnbilledLines,
} from '../goodsReceiptList';
import { parseSort } from '../../utils/listQuery';

describe('buildGoodsReceiptWhere', () => {
  it('hides legacy backfill STTs by default', () => {
    expect(buildGoodsReceiptWhere({})).toEqual({ ok: true, where: { isLegacyBackfill: false } });
  });

  it('includes legacy backfill STTs on request', () => {
    expect(buildGoodsReceiptWhere({ includeLegacy: 'true' })).toEqual({ ok: true, where: {} });
  });

  it('maps derived billing statuses', () => {
    const where = (status: string) => {
      const r = buildGoodsReceiptWhere({ status, includeLegacy: 'true' });
      return r.ok ? r.where : null;
    };
    // E5-R12: a partially billed STT is both still to bill and invoiced.
    expect(where('Uninvoiced')).toEqual({ status: 'Submitted', billingStatus: { not: 'Billed' }, isCustomerOwned: false });
    expect(where('Invoiced')).toEqual({ status: 'Submitted', billingStatus: { not: 'Unbilled' } });
    expect(where('CustomerOwned')).toEqual({ status: 'Submitted', isCustomerOwned: true });
    expect(where('Cancelled')).toEqual({ status: 'Cancelled' });
    // Older callers: "Submitted" = posted and not invoiced (titipan included).
    expect(where('Submitted')).toEqual({ status: 'Submitted', billingStatus: { not: 'Billed' } });
  });

  it('does not share the status template between calls', () => {
    const a = buildGoodsReceiptWhere({ status: 'Invoiced', partyId: 'p1' });
    const b = buildGoodsReceiptWhere({ status: 'Invoiced' });
    expect(a.ok && a.where.partyId).toBe('p1');
    expect(b.ok && b.where.partyId).toBeUndefined();
  });

  it('maps supplier, local-day date range and search', () => {
    const r = buildGoodsReceiptWhere({
      partyId: 'p1',
      startDate: '2026-03-01',
      endDate: '2026-03-01',
      search: ' B 1234 ',
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.where.partyId).toBe('p1');
    expect(r.where.date).toEqual({
      gte: new Date('2026-02-28T17:00:00.000Z'),
      lt: new Date('2026-03-01T17:00:00.000Z'),
    });
    expect(r.where.OR).toEqual([
      { sttNumber: { contains: 'B 1234', mode: 'insensitive' } },
      { supplier: { name: { contains: 'B 1234', mode: 'insensitive' } } },
      { nomorMobil: { contains: 'B 1234', mode: 'insensitive' } },
      { purchaseOrder: { poNumber: { contains: 'B 1234', mode: 'insensitive' } } },
    ]);
  });

  it('rejects unknown statuses and malformed dates', () => {
    expect(buildGoodsReceiptWhere({ status: 'Paid' })).toEqual({ ok: false, error: 'Status STT tidak dikenal.' });
    expect(buildGoodsReceiptWhere({ startDate: '2026-1-1' }).ok).toBe(false);
    expect(buildGoodsReceiptWhere({ endDate: 'kemarin' }).ok).toBe(false);
  });
});

describe('goodsReceiptOrderBy', () => {
  it('defaults to newest date with the STT number as tie-breaker', () => {
    expect(goodsReceiptOrderBy(DEFAULT_GOODS_RECEIPT_SORT)).toEqual([{ date: 'desc' }, { sttNumber: 'desc' }]);
  });

  it('sorts by supplier name and STT number alone', () => {
    expect(goodsReceiptOrderBy({ field: 'supplier', dir: 'asc' })).toEqual([
      { supplier: { name: 'asc' } },
      { sttNumber: 'asc' },
    ]);
    expect(goodsReceiptOrderBy({ field: 'sttNumber', dir: 'desc' })).toEqual([{ sttNumber: 'desc' }]);
  });

  it('ignores sort fields outside the whitelist', () => {
    expect(parseSort('nomorMobil', GOODS_RECEIPT_SORT_FIELDS, DEFAULT_GOODS_RECEIPT_SORT)).toEqual(
      DEFAULT_GOODS_RECEIPT_SORT,
    );
  });
});

const line = (id: string, quantity: number, qtyInvoiced: number, qtyReturnedUnbilled = 0) => ({
  id, quantity, qtyInvoiced, qtyReturnedUnbilled, itemName: 'Gabah',
});

describe('withUnbilledLines: /pending lines with their remainder (E5-R12, PR-7.9c)', () => {
  it('adds unbilledQty and billingStatus per line and keeps the header', () => {
    const stt = { id: 'stt-1', sttNumber: 'STT-1', items: [line('a', 1000, 600), line('b', 200, 0, 50)] };
    const out = withUnbilledLines(stt);
    expect(out.sttNumber).toBe('STT-1');
    expect(out.items.map((l) => [l.id, l.unbilledQty.toString(), l.billingStatus, l.itemName])).toEqual([
      ['a', '400', 'Partial', 'Gabah'],
      ['b', '150', 'Unbilled', 'Gabah'],
    ]);
  });

  it('drops a line billed in full and does not touch the input', () => {
    const stt = { id: 'stt-1', items: [line('a', 300, 300), line('b', 200, 0)] };
    const out = withUnbilledLines(stt);
    expect(out.items.map((l) => l.id)).toEqual(['b']);
    expect(stt.items).toHaveLength(2);
    expect(stt.items[0]).not.toHaveProperty('unbilledQty');
  });

  it('drops a line returned in full from the STT', () => {
    expect(withUnbilledLines({ items: [line('a', 300, 0, 300)] }).items).toEqual([]);
  });
});
