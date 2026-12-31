import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mayView } = vi.hoisted(() => ({ mayView: vi.fn() }));
vi.mock('../approvalRequestDocument', () => ({ mayViewRequestDocument: mayView }));

import { requestPartyName, withPartyAndDate } from '../approvalRequestParty';

const found = { supplier: { name: 'CV Supplier' }, customer: { name: 'PT Customer' }, party: null, payeeName: 'Rini' };
const model = () => ({ findUnique: vi.fn().mockResolvedValue(found) });
const db = {
  purchaseOrder: model(), purchaseInvoice: model(), goodsReceipt: model(), salesInvoice: model(),
  salesReturn: model(), purchaseReturn: model(), deliveryOrder: model(), paymentRequest: model(),
  productionRun: { findUnique: vi.fn().mockResolvedValue({ date: new Date('2641-02-04T00:00:00.000Z') }) },
};
const reader = { userId: 'u-boss', role: 'Accountant' };
const ask = (over: Record<string, unknown>) =>
  requestPartyName(db as never, { documentType: 'PurchaseOrder', documentId: 'd1', payload: null, requestedBy: 'u-staff', ...over } as never, reader);

beforeEach(() => mayView.mockReset().mockResolvedValue(true));

describe('requestPartyName', () => {
  it.each([
    ['PurchaseOrder', 'CV Supplier'],
    ['PurchaseInvoiceRevisePrice', 'CV Supplier'],
    ['SalesInvoiceCloseRemainder', 'PT Customer'],
    ['DeliveryOrder', 'PT Customer'],
    ['PaymentRequest', 'Rini'],
  ])('reads the party of the document of a %s request', async (documentType, name) => {
    expect(await ask({ documentType })).toBe(name);
  });

  it('reads the Supplier of a purchase return from its source: the request has no document yet', async () => {
    expect(await ask({ documentType: 'PurchaseReturn', documentId: null, payload: { purchaseInvoiceId: 'pi-1' } })).toBe('CV Supplier');
    expect(db.purchaseInvoice.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'pi-1' } }));
    expect(await ask({ documentType: 'PurchaseReturn', documentId: null, payload: { goodsReceiptId: 'stt-1' } })).toBe('CV Supplier');
  });

  it('reads the Customer of a waiting sales return from its Invoice, in the list too', async () => {
    const waiting = { documentType: 'SalesReturn', documentId: null, payload: { salesInvoiceId: 'si-1' }, requestedBy: 'u-staff' };
    expect(await ask(waiting)).toBe('PT Customer');
    expect(db.salesInvoice.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'si-1' } }));
    expect(await withPartyAndDate(db as never, [waiting] as never, reader)).toEqual([{ ...waiting, partyName: 'PT Customer' }]);
  });

  it('reads the Customer of a waiting return before billing from its Surat Jalan', async () => {
    expect(await ask({ documentType: 'SalesReturn', documentId: null, payload: { deliveryOrderId: 'sj-1' } })).toBe('PT Customer');
    expect(db.deliveryOrder.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'sj-1' } }));
  });

  it('is null without a document, for a type without a party, and for an unknown type', async () => {
    expect(await ask({ documentId: null })).toBeNull();
    expect(await ask({ documentType: 'ProductionRunEdit' })).toBeNull();
    expect(await ask({ documentType: 'toString' })).toBeNull();
  });

  it('does not tell a requester the party of a document they may not open', async () => {
    mayView.mockResolvedValue(false);
    expect(await ask({ requestedBy: 'u-boss' })).toBeNull();
    expect(await ask({})).toBe('CV Supplier');
  });
});

describe('withPartyAndDate', () => {
  it('reads the date of the document itself, also where the request proposes another one', async () => {
    const rows = [
      { documentType: 'ProductionRunEdit', documentId: 'run', payload: { date: '2641-01-01' }, requestedBy: 'u-staff' },
      { documentType: 'PurchaseInvoice', documentId: null, payload: { date: '2641-01-01' }, requestedBy: 'u-staff' },
    ];
    const [edit, waiting] = await withPartyAndDate(db as never, rows as never, reader) as unknown as { documentDate?: string }[];
    expect(edit.documentDate).toBe('2641-02-04');
    expect(waiting.documentDate).toBeUndefined();
  });
});
