import { describe, expect, it } from 'vitest';
import { canCreateSalesOrderFromQuotation, quotationToSalesOrderPrefill } from './so-from-quotation';

const quotation = {
  id: 'q-1',
  quotationNumber: 'QTN-202610-0001',
  partyId: 'cust-1',
  status: 'Accepted',
  notes: 'Kirim minggu depan',
  potongan: '10000',
  biayaLain: '5000',
  taxPct: '0',
  grandTotal: '1365860',
  salesInvoice: null,
  salesOrders: [],
  items: [
    { inventoryItemId: 'inv-1', itemName: 'Beras', quantity: '100', unit: 'Kg', rate: '12000', discount: '2', taxPct: '11', pphPct: '0', description: null },
    { inventoryItemId: null, itemName: 'Ongkos kirim', quantity: '1', unit: 'Jasa', rate: '50000', taxPct: '11' },
  ],
};

describe('canCreateSalesOrderFromQuotation', () => {
  it('allows an accepted quotation with no invoice or active SO', () => {
    expect(canCreateSalesOrderFromQuotation(quotation)).toBe(true);
  });
  it('blocks other statuses, billed quotations and ones already ordered', () => {
    expect(canCreateSalesOrderFromQuotation({ ...quotation, status: 'Sent' })).toBe(false);
    expect(canCreateSalesOrderFromQuotation({ ...quotation, salesInvoice: { id: 'si-1' } })).toBe(false);
    expect(canCreateSalesOrderFromQuotation({ ...quotation, salesOrders: [{ id: 'so-1', soNumber: 'PSN-1' }] })).toBe(false);
    expect(canCreateSalesOrderFromQuotation(null)).toBe(false);
  });
});

describe('quotationToSalesOrderPrefill', () => {
  it('carries the quotation id, customer, totals and lines', () => {
    const p = quotationToSalesOrderPrefill(quotation);
    expect(p).toMatchObject({
      quotationId: 'q-1',
      partyId: 'cust-1',
      potongan: 10000,
      biayaLain: 5000,
      source: { total: 1365860 },
    });
    expect(p.items).toEqual([
      { inventoryItemId: 'inv-1', itemName: 'Beras', quantity: 100, unit: 'Kg', rate: 12000, discount: 2, taxPct: 11, pphPct: 0, description: '' },
      { inventoryItemId: '', itemName: 'Ongkos kirim', quantity: 1, unit: 'Jasa', rate: 50000, discount: 0, taxPct: 11, pphPct: 0, description: '' },
    ]);
  });

  it('carries the PPN of every line, also when the lines differ', () => {
    const [goods, freight] = quotation.items;
    const mixed = quotationToSalesOrderPrefill({ ...quotation, items: [goods!, { ...freight!, taxPct: '0' }] });
    expect(mixed.items.map((it) => it.taxPct)).toEqual([11, 0]);
  });

  it('carries the day of the quotation and the VAT status of its lines', () => {
    const p = quotationToSalesOrderPrefill({ ...quotation, date: '2026-01-02', items: [{ ...quotation.items[0]!, vatStatus: 'TAXABLE' }] });
    expect(p).toMatchObject({ sourceDate: '2026-01-02', items: [{ vatStatus: 'TAXABLE' }] });
  });

  it('carries the PPh of every line', () => {
    const [goods, freight] = quotation.items;
    const p = quotationToSalesOrderPrefill({ ...quotation, items: [{ ...goods!, pphPct: '0.25' }, { ...freight!, pphPct: '2' }] });
    expect(p.items.map((it) => it.pphPct)).toEqual([0.25, 2]);
  });
});
