import { describe, expect, it } from 'vitest';
import {
  blockedHint,
  buildReturnBody,
  isBeforeSource,
  isOverRemaining,
  lineKey,
  returnSummary,
  returnResubmitDraft,
  returnTotal,
  type EligibleReturnLine,
  type EligibleReturnSource,
} from './purchase-return-lines';

const line = (over: Partial<EligibleReturnLine> = {}): EligibleReturnLine => ({
  purchaseInvoiceItemId: 'pii-1', goodsReceiptItemId: 'gri-1', sttNumber: 'STT-1', itemName: 'Gabah', inventoryItemId: 'item-1',
  warehouseId: 'wh-1', warehouseName: 'Gudang', unit: 'kg', quantity: 10000, billedQty: 0, alreadyReturned: 0, remaining: 10000,
  apUnitValue: 5000, blockedCode: null, invoices: [], ...over,
});

const source = (kind: 'invoice' | 'receipt', outstanding: number, lines: EligibleReturnLine[]): EligibleReturnSource => ({
  source: {
    kind, id: kind === 'invoice' ? 'pi-1' : 'gr-1', number: 'X-1', status: 'Submitted', date: '2026-11-01',
    earliestReturnDate: '2026-11-02', outstanding, supplier: { id: 'sup-1', name: 'Supplier A' }, blockedCode: null,
  },
  lines,
});

describe('returnSummary', () => {
  it('PRD acceptance: 500 kg @5.000 from an invoice with 20 jt outstanding lowers the payable by 2,5 jt', () => {
    expect(returnSummary(source('invoice', 20_000_000, [line()]), { 'pii-1': '500' }))
      .toEqual({ total: 2_500_000, apReduce: 2_500_000, credit: 0, accrualReduce: 0 });
  });

  it('a paid invoice turns the whole value into a Supplier credit', () => {
    expect(returnSummary(source('invoice', 0, [line()]), { 'pii-1': '500' }))
      .toEqual({ total: 2_500_000, apReduce: 0, credit: 2_500_000, accrualReduce: 0 });
  });

  it('splits at the outstanding', () => {
    expect(returnSummary(source('invoice', 1_000_000, [line()]), { 'pii-1': '500' }))
      .toMatchObject({ apReduce: 1_000_000, credit: 1_500_000 });
  });

  it('an STT not billed yet lowers the accrual only', () => {
    const stt = source('receipt', 0, [line({ purchaseInvoiceItemId: null })]);
    expect(returnSummary(stt, { 'gri-1': '100' })).toEqual({ total: 500_000, apReduce: 0, credit: 0, accrualReduce: 500_000 });
  });

  it('rounds each line to cents and ignores empty or invalid input', () => {
    const lines = [line({ apUnitValue: 3333.333333 }), line({ purchaseInvoiceItemId: 'pii-2', apUnitValue: 1 })];
    expect(returnSummary(source('invoice', 1e9, lines), { 'pii-1': '1', 'pii-2': 'abc' }).total).toBe(3333.33);
    expect(returnSummary(null, {}).total).toBe(0);
  });
});

describe('buildReturnBody', () => {
  it('sends only the invoice lines with a quantity, and the invoice id', () => {
    const eligible = source('invoice', 0, [line(), line({ purchaseInvoiceItemId: 'pii-2', goodsReceiptItemId: 'gri-2' })]);
    expect(buildReturnBody(eligible, { 'pii-1': '500', 'pii-2': '' }, { date: '2026-11-05', reason: '  rusak ' })).toEqual({
      date: '2026-11-05', purchaseInvoiceId: 'pi-1', reason: 'rusak', items: [{ purchaseInvoiceItemId: 'pii-1', quantity: 500 }],
    });
  });

  it('an STT source sends STT line ids and a null reason when empty', () => {
    const eligible = source('receipt', 0, [line({ purchaseInvoiceItemId: null })]);
    expect(buildReturnBody(eligible, { 'gri-1': '2.5' }, { date: '2026-11-05', reason: '' })).toEqual({
      date: '2026-11-05', goodsReceiptId: 'gr-1', reason: null, items: [{ goodsReceiptItemId: 'gri-1', quantity: 2.5 }],
    });
  });
});

describe('line rules', () => {
  it('keys a line by its invoice line, else its STT line', () => {
    expect(lineKey(line())).toBe('pii-1');
    expect(lineKey(line({ purchaseInvoiceItemId: null }))).toBe('gri-1');
  });

  it('flags a quantity above the remainder and a date before the source', () => {
    expect(isOverRemaining(line({ remaining: 100 }), 100)).toBe(false);
    expect(isOverRemaining(line({ remaining: 100 }), 100.5)).toBe(true);
    expect(isBeforeSource('2026-11-01', '2026-11-02')).toBe(true);
    expect(isBeforeSource('2026-11-02', '2026-11-02')).toBe(false);
    expect(isBeforeSource('2026-11-01', null)).toBe(false);
  });

  it('knows the blocked codes it can explain', () => {
    expect(blockedHint('PURCHASE_RETURN_SERVICE_LINE')).toBe('PURCHASE_RETURN_SERVICE_LINE');
    expect(blockedHint('SOMETHING_ELSE')).toBeNull();
    expect(blockedHint(null)).toBeNull();
  });
});

describe('returnTotal', () => {
  it('adds the payable, accrual and credit parts of a posted return', () => {
    expect(returnTotal({ apReducedAmount: '1000000.10', accrualReducedAmount: 0, creditCreatedAmount: '1500000.20' })).toBe(2500000.3);
  });
});

describe('returnResubmitDraft', () => {
  it('reopens an invoice return with its date, reason, notes and quantities keyed like the form', () => {
    expect(returnResubmitDraft({
      date: '2026-11-18', purchaseInvoiceId: 'pi-1', reason: 'basah', notes: 'catatan',
      items: [{ purchaseInvoiceItemId: 'pii-1', quantity: 500 }, { purchaseInvoiceItemId: 'pii-2', quantity: 0 }],
    })).toEqual({ kind: 'invoice', sourceId: 'pi-1', date: '2026-11-18', reason: 'basah', notes: 'catatan', qty: { 'pii-1': '500' } });
  });

  it('reopens an STT return by its STT line ids', () => {
    expect(returnResubmitDraft({ date: '2026-11-18', goodsReceiptId: 'gr-1', reason: null, items: [{ goodsReceiptItemId: 'gri-1', quantity: 12.5 }] }))
      .toEqual({ kind: 'receipt', sourceId: 'gr-1', date: '2026-11-18', reason: '', notes: null, qty: { 'gri-1': '12.5' } });
  });

  it('gives nothing to reopen when the payload names no source', () => {
    expect(returnResubmitDraft({ items: [] })).toBeNull();
    expect(returnResubmitDraft(null)).toBeNull();
  });
});
