import { describe, expect, it, vi } from 'vitest';
import { CompanyTaxStatus, VatStatus, VatTreatment } from '@prisma/client';

vi.mock('../../lib/prisma', () => ({ prisma: {} }));

import {
  CreateDeliveryOrderSchema, CreateInventoryItemSchema, CreatePurchaseInvoiceSchema, CreatePurchaseOrderSchema, CreateSalesInvoiceSchema,
  CreateSalesOrderSchema, CreateSalesReturnSchema, UpdateCompanySettingsSchema,
} from '../schemas';
import { NOTE_TYPES } from '../../services/deliveryCost';
import { invoiceReturn, SALES_RETURN_BEFORE_BILLING } from '../../services/salesReturnPlan';

const ID = '7d9f3c1e-2b4a-4c6d-8e0f-1a2b3c4d5e6f';
const line = { itemName: 'Beras', quantity: 1, rate: 100 };
const parse = (schema: { safeParse: (v: unknown) => { success: boolean; data?: unknown; error?: { issues: { message: string }[] } } }, body: unknown) => schema.safeParse(body);

describe('PPN rate of a line', () => {
  it('stays apart when it was left out and when it was 0, so an omitted rate can follow the item', () => {
    const sale = (item: object) => CreateSalesInvoiceSchema.parse({ date: '2026-12-01', partyId: 'p', items: [{ ...line, ...item }] }).items[0].taxPct;
    expect([sale({}), sale({ taxPct: 0 }), sale({ taxPct: '11' })]).toEqual([undefined, 0, 11]);
    const order = CreateSalesOrderSchema.parse({ date: '2026-12-01', partyId: 'p', items: [{ ...line, unit: 'kg' }] });
    expect([order.taxPct, order.items[0].taxPct]).toEqual([undefined, undefined]);
    expect(CreatePurchaseOrderSchema.parse({ date: '2026-12-01', items: [{ ...line, unit: 'kg' }] }).items[0].taxPct).toBeUndefined();
  });
});

describe('choices repeat the lists of the code', () => {
  const accepts = (schema: Parameters<typeof parse>[0], body: (v: string) => unknown, values: readonly string[]) => {
    expect(values.filter((v) => !parse(schema, body(v)).success)).toEqual([]);
    expect(parse(schema, body('OTHER')).success).toBe(false);
  };
  it('note types, VAT status, VAT treatment and tax status', () => {
    accepts(CreateDeliveryOrderSchema, (noteType) => ({ date: '2026-12-01', partyId: ID, noteType, items: [{ itemName: 'x', quantity: 1, unit: 'kg' }] }), NOTE_TYPES);
    accepts(CreateInventoryItemSchema, (vatStatus) => ({ code: 'a', name: 'a', unit: 'kg', vatStatus }), Object.values(VatStatus));
    accepts(CreatePurchaseInvoiceSchema, (vatTreatment) => ({ date: '2026-12-01', partyId: 'p', items: [{ ...line, vatTreatment }] }), Object.values(VatTreatment));
    accepts(UpdateCompanySettingsSchema, (taxStatus) => ({ taxStatus }), Object.values(CompanyTaxStatus));
  });
});

describe('a sales return names one source', () => {
  const body = (over: object, item: object) => ({ date: '2026-12-01', items: [{ quantity: 1, ...item }], ...over });
  it('an Invoice with its lines, or a Surat Jalan with its lines', () => {
    expect(parse(CreateSalesReturnSchema, body({ salesInvoiceId: 'i' }, { salesInvoiceItemId: 'l' })).success).toBe(true);
    expect(parse(CreateSalesReturnSchema, body({ deliveryOrderId: 'd' }, { deliveryOrderItemId: 'l' })).success).toBe(true);
    for (const [over, item] of [
      [{}, { salesInvoiceItemId: 'l' }], [{ salesInvoiceId: 'i', deliveryOrderId: 'd' }, { salesInvoiceItemId: 'l' }], [{ salesInvoiceId: 'i' }, {}],
      [{ salesInvoiceId: 'i' }, { deliveryOrderItemId: 'l' }], [{ deliveryOrderId: 'd' }, { salesInvoiceItemId: 'l' }],
    ]) expect(parse(CreateSalesReturnSchema, body(over, item)).success, JSON.stringify([over, item])).toBe(false);
  });

  it('only an Invoice return is posted for now', () => {
    const invoice = CreateSalesReturnSchema.parse(body({ salesInvoiceId: 'i' }, { salesInvoiceItemId: 'l' }));
    expect(invoiceReturn(invoice)).toMatchObject({ salesInvoiceId: 'i', items: [{ salesInvoiceItemId: 'l', quantity: 1, restock: true }] });
    const note = CreateSalesReturnSchema.parse(body({ deliveryOrderId: 'd' }, { deliveryOrderItemId: 'l' }));
    expect(() => invoiceReturn(note)).toThrowError(expect.objectContaining({ code: SALES_RETURN_BEFORE_BILLING }));
  });
});

describe('company tax settings', () => {
  it('a field left out stays out, null clears, a blank percentage is refused', () => {
    expect(UpdateCompanySettingsSchema.parse({ companyName: 'x' })).toEqual({ companyName: 'x' });
    expect(UpdateCompanySettingsSchema.parse({ pkpUntil: null, defaultVatPct: '11' })).toEqual({ pkpUntil: null, defaultVatPct: 11 });
    for (const bad of [{ defaultVatPct: '' }, { defaultVatPct: 101 }, { pkpSince: '2026-02-31' }, { deliveryAccrualFrom: '2026-12-02' }]) {
      expect(parse(UpdateCompanySettingsSchema, bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
