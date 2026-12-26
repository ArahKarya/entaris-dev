import { describe, expect, it } from 'vitest';
import { translateMessage } from '../../i18n/translateMessage';
import { assertDateOrder, DATE_ORDER_INVALID, DATE_ORDER_MESSAGES, isWrongOrder, sameDay } from '../dateOrder';
import { CreatePurchaseOrderSchema, CreateSalesOrderSchema } from '../schemas';

describe('the order of two dates of one record (S14 #28)', () => {
  it('refuses only an earlier second day', () => {
    expect(isWrongOrder('2026-12-25', '2026-12-24')).toBe(true);
    expect(isWrongOrder('2026-12-25', '2026-12-25')).toBe(false);
    expect(isWrongOrder('2026-12-25T10:00:00.000Z', '2026-12-25')).toBe(false);
    expect(isWrongOrder(new Date('2026-12-25T00:00:00Z'), '2026-12-01')).toBe(true);
    expect(isWrongOrder('2026-12-25', null)).toBe(false);
    expect(isWrongOrder('', '2026-12-25')).toBe(false);
  });

  it('takes unusual dates: an old document, one far away', () => {
    expect(isWrongOrder('2001-01-01', '2050-01-01')).toBe(false);
  });

  it('names the rule in both languages with a stable code', () => {
    expect(() => assertDateOrder('invoiceDue', '2026-12-25', '2026-12-20')).toThrow(expect.objectContaining({ code: DATE_ORDER_INVALID, status: 400 }));
    for (const message of Object.values(DATE_ORDER_MESSAGES)) expect(translateMessage(message, 'en')).toMatch(/cannot be before/);
    expect(sameDay(null, undefined)).toBe(true);
    expect(sameDay(new Date('2026-12-25T00:00:00Z'), '2026-12-25')).toBe(true);
  });

  it('checks the delivery date of purchase and sales orders', () => {
    const line = { itemName: 'Gabah', quantity: 1, unit: 'Kg', rate: 1 };
    const issues = (r: { success: boolean; error?: { issues: { message: string }[] } }) => r.error?.issues.map((i) => i.message) ?? [];
    expect(issues(CreatePurchaseOrderSchema.safeParse({ date: '2026-12-25', expectedDeliveryDate: '2026-12-01', items: [line] }))).toEqual([DATE_ORDER_MESSAGES.orderDelivery]);
    expect(CreatePurchaseOrderSchema.safeParse({ date: '2026-12-25', expectedDeliveryDate: null, items: [line] }).success).toBe(true);
    const so = { date: '2026-12-25', partyId: 'c', items: [line] };
    expect(issues(CreateSalesOrderSchema.safeParse({ ...so, expectedDelivery: '2026-12-24' }))).toEqual([DATE_ORDER_MESSAGES.salesOrderDelivery]);
    expect(CreateSalesOrderSchema.safeParse({ ...so, expectedDelivery: '2026-12-25' }).success).toBe(true);
  });
});
