import { describe, expect, it } from 'vitest';
import { defaultItem, type InvoiceItem } from './invoice-item';
import {
  approvalReceiptQtyMismatch,
  billingModePayload,
  goodsReceiptDisplayStatus,
  partialClosesLine,
  receiptBillingIssue,
  receiptLinesToItems,
  withBillingMode,
  type PendingReceipt,
} from './receipt-billing';

// STT 1.000 kg, 600 kg already billed partially: 400 kg left (E5-R12 acceptance numbers).
const stt: PendingReceipt = {
  id: 'gr-1',
  sttNumber: 'STT-202611-0001',
  date: '2026-11-02',
  nomorMobil: 'B 1234 ABC',
  billingStatus: 'Partial',
  items: [
    { id: 'gri-1', itemName: 'Gabah', inventoryItemId: 'gabah', warehouseId: 'wh-1', unit: 'Kg', quantity: '1000', unbilledQty: '400', billingStatus: 'Partial' },
  ],
};

const sttLine = (over: Partial<InvoiceItem> = {}): InvoiceItem => ({
  ...defaultItem(),
  goodsReceiptItemId: 'gri-1',
  timbanganDiterima: 400,
  receiptRemainder: 400,
  ...over,
});

describe('receiptLinesToItems', () => {
  it('prefills the remainder, not the STT quantity, and defaults to the final billing', () => {
    const [line] = receiptLinesToItems(stt, () => 'id-1');
    expect(line).toMatchObject({
      id: 'id-1',
      itemName: 'Gabah',
      inventoryItemId: 'gabah',
      warehouseId: 'wh-1',
      goodsReceiptItemId: 'gri-1',
      timbanganDiterima: 400,
      receiptRemainder: 400,
      billingMode: 'final',
      nomorMobil: 'B 1234 ABC',
      rate: 0,
    });
  });

  it('takes price, rate and VAT treatment from the PO, and leaves the treatment open without one', () => {
    const poTerms = { poNumber: 'PO-1', unitPrice: 5000, taxPct: 11, vatTreatment: 'SHARED' as const };
    expect(receiptLinesToItems({ ...stt, items: [{ ...stt.items![0]!, poTerms }] })[0]).toMatchObject({ rate: 5000, taxPct: 11, vatTreatment: 'SHARED' });
    expect(receiptLinesToItems(stt)[0]!.vatTreatment).toBeNull();
  });

  it('falls back to the STT quantity when the server sends no remainder', () => {
    const [line] = receiptLinesToItems({ ...stt, items: [{ id: 'gri-2', quantity: '750.5' }] });
    expect(line.timbanganDiterima).toBe(750.5);
    expect(line.receiptRemainder).toBe(750.5);
  });
});

describe('billing mode', () => {
  it('is sent on every STT line, final when unset, and null without an STT link', () => {
    expect(billingModePayload({ goodsReceiptItemId: 'gri-1', billingMode: 'partial' })).toEqual({ billingMode: 'partial' });
    expect(billingModePayload({ goodsReceiptItemId: 'gri-1' })).toEqual({ billingMode: 'final' });
    expect(billingModePayload({ goodsReceiptItemId: null, billingMode: 'partial' })).toEqual({ billingMode: null });
  });

  it('switching to partial clears refaksi; the received weight follows the truck weight when there is one', () => {
    const withTruck = withBillingMode(sttLine({ timbanganTruk: 400, refaksi: 20, timbanganDiterima: 380 }), 'partial');
    expect(withTruck).toMatchObject({ billingMode: 'partial', refaksi: 0, timbanganDiterima: 400 });
    const noTruck = withBillingMode(sttLine({ refaksi: 20, timbanganDiterima: 380 }), 'partial');
    expect(noTruck).toMatchObject({ refaksi: 0, timbanganDiterima: 380 });
  });

  it('switching to final keeps the quantities', () => {
    const line = sttLine({ billingMode: 'partial', timbanganDiterima: 250 });
    expect(withBillingMode(line, 'final')).toEqual({ ...line, billingMode: 'final' });
  });
});

describe('receiptBillingIssue', () => {
  it('refuses more than the remainder in either mode', () => {
    expect(receiptBillingIssue(sttLine({ timbanganDiterima: 400.001 }))).toBe('overRemainder');
    expect(receiptBillingIssue(sttLine({ billingMode: 'partial', timbanganDiterima: 600 }))).toBe('overRemainder');
    expect(receiptBillingIssue(sttLine({ billingMode: 'partial', timbanganDiterima: 400 }))).toBeNull();
  });

  it('refuses refaksi on a partial billing only', () => {
    expect(receiptBillingIssue(sttLine({ billingMode: 'partial', refaksi: 5, timbanganDiterima: 300 }))).toBe('partialRefaksi');
    expect(receiptBillingIssue(sttLine({ billingMode: 'final', refaksi: 20, timbanganDiterima: 380 }))).toBeNull();
  });

  it('leaves lines without STT link or without a known remainder to the server', () => {
    expect(receiptBillingIssue({ ...defaultItem(), timbanganDiterima: 9999 })).toBeNull();
    expect(receiptBillingIssue(sttLine({ receiptRemainder: null, timbanganDiterima: 9999 }))).toBeNull();
  });

  it('compares on the 3-decimal grid', () => {
    expect(receiptBillingIssue(sttLine({ receiptRemainder: 0.3, timbanganDiterima: 0.1 + 0.2 }))).toBeNull();
  });
});

describe('partialClosesLine', () => {
  it('is true only for a partial billing of the whole remainder', () => {
    expect(partialClosesLine(sttLine({ billingMode: 'partial' }))).toBe(true);
    expect(partialClosesLine(sttLine({ billingMode: 'partial', timbanganDiterima: 100 }))).toBe(false);
    expect(partialClosesLine(sttLine({ billingMode: 'final' }))).toBe(false);
  });
});

describe('approvalReceiptQtyMismatch', () => {
  const stt1000 = { quantity: 1000, unbilledQty: 400 };

  it('measures a final billing against the remainder, refaksi included', () => {
    expect(approvalReceiptQtyMismatch({ qty: 380, refaksi: 20, billingMode: 'final' }, stt1000)).toBe(false);
    expect(approvalReceiptQtyMismatch({ qty: 400, refaksi: 0, billingMode: null }, stt1000)).toBe(false);
    expect(approvalReceiptQtyMismatch({ qty: 1000, refaksi: 0, billingMode: null }, stt1000)).toBe(true);
  });

  it('lets a partial billing stay below the remainder, not above', () => {
    expect(approvalReceiptQtyMismatch({ qty: 150, refaksi: 0, billingMode: 'partial' }, stt1000)).toBe(false);
    expect(approvalReceiptQtyMismatch({ qty: 401, refaksi: 0, billingMode: 'partial' }, stt1000)).toBe(true);
  });

  it('uses the STT quantity when the context has no remainder', () => {
    expect(approvalReceiptQtyMismatch({ qty: 1000, refaksi: 0 }, { quantity: 1000 })).toBe(false);
  });
});

describe('goodsReceiptDisplayStatus', () => {
  const row = { status: 'Submitted', isCustomerOwned: false };

  it('follows billing_status: Billed, Partial, Unbilled', () => {
    expect(goodsReceiptDisplayStatus({ ...row, billingStatus: 'Billed', invoice: { id: 'pi-1' } })).toBe('Invoiced');
    expect(goodsReceiptDisplayStatus({ ...row, billingStatus: 'Partial', invoice: { id: 'pi-1' } })).toBe('Partial');
    expect(goodsReceiptDisplayStatus({ ...row, billingStatus: 'Unbilled', invoice: null })).toBe('Uninvoiced');
  });

  it('keeps customer-owned, cancelled and draft STTs, and falls back to the invoice link', () => {
    expect(goodsReceiptDisplayStatus({ ...row, isCustomerOwned: true, billingStatus: 'Unbilled' })).toBe('CustomerOwned');
    expect(goodsReceiptDisplayStatus({ ...row, status: 'Cancelled', billingStatus: 'Partial' })).toBe('Cancelled');
    expect(goodsReceiptDisplayStatus({ ...row, invoice: { id: 'pi-1' } })).toBe('Invoiced');
    expect(goodsReceiptDisplayStatus(row)).toBe('Uninvoiced');
  });
});
