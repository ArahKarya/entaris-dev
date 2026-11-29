import { describe, expect, it } from 'vitest';
import { matchPurchaseInvoiceLines } from '../threeWayMatchLoad';
import { softVariancesOf } from '../purchaseInvoiceMatch';

interface PoRow { id: string; quantity: number; unit: string; estimatedRate: number; discount: number }
interface GrRow { id: string; quantity: number; unit: string; po: PoRow | null }

const poLine = (over: Partial<PoRow> = {}): PoRow => ({
  id: 'poi-1', quantity: 10_000, unit: 'kg', estimatedRate: 6_000, discount: 0, ...over,
});
const sttLine = (over: Partial<GrRow> = {}): GrRow => ({ id: 'gri-1', quantity: 10_000, unit: 'kg', po: poLine(), ...over });

/** Read-only stand-in for the two queries the loader makes. */
function fakeDb(grs: GrRow[], otherBilled: Array<{ quantity: number; gr: GrRow }> = []) {
  const db = {
    goodsReceiptItem: {
      findMany: async () =>
        grs.map((g) => ({
          id: g.id,
          quantity: g.quantity,
          unit: g.unit,
          goodsReceipt: { sttNumber: 'STT-1' },
          purchaseOrderItem: g.po && { ...g.po, purchaseOrder: { poNumber: 'PO-1' } },
        })),
    },
    purchaseInvoiceItem: {
      findMany: async () =>
        otherBilled.map((r) => ({
          quantity: r.quantity,
          goodsReceiptItem: {
            unit: r.gr.unit,
            purchaseOrderItemId: r.gr.po?.id ?? null,
            purchaseOrderItem: r.gr.po && { unit: r.gr.po.unit },
          },
        })),
    },
  };
  return db as unknown as Parameters<typeof matchPurchaseInvoiceLines>[0];
}

const invoiceLine = (over: Record<string, unknown> = {}) => ({
  itemName: 'Gabah', unit: 'kg', quantity: 10_000, rate: 6_000, goodsReceiptItemId: 'gri-1', ...over,
});

describe('matchPurchaseInvoiceLines', () => {
  it('has no PO price to compare for a PO line priced 0, like the receipt cost rule', async () => {
    const db = fakeDb([sttLine({ po: poLine({ estimatedRate: 0 }) })]);
    const match = await matchPurchaseInvoiceLines(db, [invoiceLine({ rate: 5_000 })]);
    expect(match.lines[0]).toMatchObject({ poItemId: 'poi-1', poUnitPrice: null, priceDiff: null, status: 'match' });
    expect(softVariancesOf(match)).toEqual([]);
  });

  it('still counts over-billing on a PO line priced 0', async () => {
    const db = fakeDb([sttLine({ po: poLine({ estimatedRate: 0 }) })], [{ quantity: 10_000, gr: sttLine({ id: 'gri-0', po: poLine({ estimatedRate: 0 }) }) }]);
    const match = await matchPurchaseInvoiceLines(db, [invoiceLine()]);
    expect(match.lines[0]).toMatchObject({ overOrderedQty: 10_000, status: 'qty' });
  });

  it('compares the DPP per paid unit after potonganItem with the PO price', async () => {
    const db = fakeDb([sttLine()]);
    const match = await matchPurchaseInvoiceLines(db, [invoiceLine({ rate: 6_300, potonganItem: 3_000_000 })]);
    expect(match.lines[0]).toMatchObject({ invoiceUnitPrice: 6_000, poUnitPrice: 6_000, status: 'match' });
    expect(softVariancesOf(match)).toEqual([]);
  });

  it('flags a price above the PO without potonganItem', async () => {
    const match = await matchPurchaseInvoiceLines(fakeDb([sttLine()]), [invoiceLine({ rate: 6_300 })]);
    expect(match.lines[0]).toMatchObject({ invoiceUnitPrice: 6_300, status: 'price' });
  });

  it('matches an STT line in another unit than its PO line against the STT alone', async () => {
    const legacy = sttLine({ unit: 'Kg', po: poLine({ quantity: 10, unit: 'Ton', estimatedRate: 6_000_000 }) });
    const match = await matchPurchaseInvoiceLines(fakeDb([legacy]), [invoiceLine()]);
    expect(match.lines[0]).toMatchObject({
      poItemId: null, orderedQty: null, poUnitPrice: null, overOrderedQty: null, receiptQty: 10_000, status: 'match',
    });
    expect(softVariancesOf(match)).toEqual([]);
  });

  it('treats a unit that differs only in case as the same unit', async () => {
    const match = await matchPurchaseInvoiceLines(fakeDb([sttLine({ unit: 'Kg' })]), [invoiceLine()]);
    expect(match.lines[0]).toMatchObject({ poItemId: 'poi-1', poUnitPrice: 6_000 });
  });

  it('does not count other invoices billed through an STT line in another unit', async () => {
    const tonLine = sttLine({ id: 'gri-0', unit: 'Ton' });
    const match = await matchPurchaseInvoiceLines(fakeDb([sttLine()], [{ quantity: 10, gr: tonLine }]), [invoiceLine()]);
    expect(match.lines[0]).toMatchObject({ otherBilledQty: 0, overOrderedQty: null });
  });
});
