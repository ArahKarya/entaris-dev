import { beforeEach, describe, expect, it, vi } from 'vitest';

const { denied } = vi.hoisted(() => ({ denied: new Set<string>() }));
vi.mock('./permissions', async (orig) => ({
  ...(await orig<typeof import('./permissions')>()), can: (module: string) => !denied.has(module), getStoredUser: () => ({ id: 'u1' }),
}));

import { matchRoute } from '@/app/routes';
import { documentLink, openableDocumentLink } from './documentLink';

const ref = (type: string) => ({ type, id: 'id-1', number: 'NO/1' });
/** Every document type a journal can come from (SourceDocumentType on the server) that has a page. */
const JOURNAL_TYPES = [
  'SalesInvoice', 'PurchaseInvoice', 'Payment', 'GoodsReceipt', 'SalesReturn', 'PurchaseReturn', 'StockOpname', 'ProductionRun', 'StockMovement',
  'VendorDepositApplication', 'CustomerDepositApplication', 'PaymentRequest', 'CashBookDraft', 'ProjectGuarantee', 'ProjectGuaranteeSettlement',
  'FixedAsset', 'DepreciationEntry', 'GaMaterialRequest', 'GaVehicleServiceLog', 'GaVehicleTax',
];

describe('documentLink (48)', () => {
  beforeEach(() => denied.clear());

  it.each(JOURNAL_TYPES)('%s opens an existing page, on the document', (type) => {
    const href = documentLink(ref(type))!;
    expect(matchRoute(href)).toBeTruthy();
    expect(href).toMatch(/([?&]q=NO%2F1|\/id-1)$/);
  });

  it('gives no link for a kind without a page', () => {
    expect(documentLink(ref('FiscalYear'))).toBeNull();
    expect(documentLink(ref('CogsBackfillSettlement'))).toBeNull();
  });

  it('gives no link to a page or a tab the user may not open', () => {
    expect(openableDocumentLink(ref('ProductionRun'))).toBe('/inventory?tab=production&view=data&q=NO%2F1');
    denied.add('production').add('sales_invoice').add('sales');
    expect(openableDocumentLink(ref('ProductionRun'))).toBeNull();
    expect(openableDocumentLink(ref('SalesInvoice'))).toBeNull();
    expect(openableDocumentLink(ref('StockMovement'))).toBe('/inventory?tab=movements&q=NO%2F1');
  });
});
