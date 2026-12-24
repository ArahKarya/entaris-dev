import { describe, it, expect } from 'vitest';
import { resolveSearchScope, type SearchScope } from '../searchScope';

const allow = (modules: string[]) => async (module: string) => modules.includes(module);

/** The list gate of each gated record type (index.ts); globalSearch.integration.test.ts checks it. */
const MODULES = {
  salesInvoices: 'sales_invoice',
  purchaseInvoices: 'purchase_invoice',
  payments: 'payment',
  journals: 'journal',
  salesOrders: 'sales_order',
  deliveryOrders: 'delivery_order',
  quotations: 'quotation',
  salesReturns: 'sales_return',
  purchaseOrders: 'purchase_order',
  goodsReceipts: 'goods_receipt',
  purchaseReturns: 'purchase_return',
} as const;

/** Lists every signed-in user may read; payment requests are limited per row. */
const OPEN = ['accounts', 'items', 'parties', 'paymentRequests'];

const granted = (scope: SearchScope) =>
  Object.entries(scope).filter(([, allowed]) => allowed).map(([type]) => type).sort();

describe('resolveSearchScope', () => {
  it.each(Object.entries(MODULES))('opens %s only with view on %s', async (type, module) => {
    expect(granted(await resolveSearchScope(allow([module])))).toEqual([...OPEN, type].sort());
  });

  it('grants every source when all modules are viewable', async () => {
    const scope = await resolveSearchScope(allow(Object.values(MODULES)));
    expect(Object.keys(scope)).toHaveLength(15);
    expect(Object.values(scope).every(Boolean)).toBe(true);
  });

  it('keeps the lists that are open to every user without any module right', async () => {
    expect(granted(await resolveSearchScope(allow([])))).toEqual(OPEN);
  });

  it('fails closed when the permission check throws', async () => {
    const scope = await resolveSearchScope(async () => {
      throw new Error('db down');
    });
    expect(granted(scope)).toEqual(OPEN);
  });
});
