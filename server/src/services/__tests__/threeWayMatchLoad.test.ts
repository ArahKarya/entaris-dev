import { describe, expect, it } from 'vitest';
import { matchPurchaseInvoiceLines } from '../threeWayMatchLoad';
import { softVariancesOf } from '../purchaseInvoiceMatch';

interface PoRow { id: string; quantity: number; unit: string; estimatedRate: number; discount: number }
interface GrRow { id: string; quantity: number; unit: string; po: PoRow | null; qtyInvoiced?: number; qtyReturnedUnbilled?: number }
interface OwnLine { goodsReceiptItemId: string; receiptQtyCovered: number | null }

const poLine = (over: Partial<PoRow> = {}): PoRow => ({
  id: 'poi-1', quantity: 10_000, unit: 'kg', estimatedRate: 6_000, discount: 0, ...over,
});
const sttLine = (over: Partial<GrRow> = {}): GrRow => ({ id: 'gri-1', quantity: 10_000, unit: 'kg', po: poLine(), ...over });

/** Read-only stand-in for the queries the loader makes (own lines: those of the invoice in view). */
function fakeDb(grs: GrRow[], otherBilled: Array<{ quantity: number; gr: GrRow }> = [], ownLines: OwnLine[] = []) {
  const db = {
    goodsReceiptItem: {
      findMany: async () =>
        grs.map((g) => ({
          id: g.id,
          quantity: g.quantity,
          qtyInvoiced: g.qtyInvoiced ?? 0,
          qtyReturnedUnbilled: g.qtyReturnedUnbilled ?? 0,
          unit: g.unit,
          goodsReceipt: { sttNumber: 'STT-1' },
          purchaseOrderItem: g.po && { ...g.po, purchaseOrder: { poNumber: 'PO-1' } },
        })),
    },
    purchaseInvoiceItem: {
      findMany: async ({ where }: { where: { purchaseInvoiceId?: unknown } }) =>
        typeof where.purchaseInvoiceId === 'string' ? ownLines : otherBilled.map((r) => ({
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

  // E5-R12 (PR-7.9c): the receipt side is what the STT line has left to bill.
  it('matches a closing invoice for 400 against the 400 left of an STT of 1.000 billed 600', async () => {
    const stt = sttLine({ quantity: 1_000, qtyInvoiced: 600, po: poLine({ quantity: 1_000 }) });
    const match = await matchPurchaseInvoiceLines(fakeDb([stt]), [invoiceLine({ quantity: 400, billingMode: 'final' })]);
    expect(match.lines[0]).toMatchObject({ receiptQty: 400, qtyDiff: 0, status: 'match' });
  });

  it('flags a closing invoice that bills less than what is left', async () => {
    const stt = sttLine({ quantity: 1_000, qtyInvoiced: 600, po: poLine({ quantity: 1_000 }) });
    const match = await matchPurchaseInvoiceLines(fakeDb([stt]), [invoiceLine({ quantity: 380 })]);
    expect(match.lines[0]).toMatchObject({ receiptQty: 400, qtyDiff: -20, status: 'qty' });
  });

  it('takes a return straight from the STT off the receipt quantity', async () => {
    const stt = sttLine({ quantity: 1_000, qtyReturnedUnbilled: 100, po: poLine({ quantity: 1_000 }) });
    const match = await matchPurchaseInvoiceLines(fakeDb([stt]), [invoiceLine({ quantity: 900 })]);
    expect(match.lines[0]).toMatchObject({ receiptQty: 900, status: 'match' });
  });

  it('adds back what the invoice in view covered, so its own lines do not shrink the receipt side', async () => {
    const stt = sttLine({ quantity: 1_000, qtyInvoiced: 1_000, po: poLine({ quantity: 1_000 }) });
    const db = fakeDb([stt], [], [{ goodsReceiptItemId: 'gri-1', receiptQtyCovered: 600 }]);
    const match = await matchPurchaseInvoiceLines(db, [invoiceLine({ quantity: 600, billingMode: 'partial' })], { excludeInvoiceId: 'pi-1' });
    expect(match.lines[0]).toMatchObject({ receiptQty: 600, qtyDiff: 0, status: 'match' });
  });

  it('reads no own lines without an invoice in view', async () => {
    const stt = sttLine({ quantity: 1_000, qtyInvoiced: 600, po: poLine({ quantity: 1_000 }) });
    const db = fakeDb([stt], [], [{ goodsReceiptItemId: 'gri-1', receiptQtyCovered: 600 }]);
    const match = await matchPurchaseInvoiceLines(db, [invoiceLine({ quantity: 400 })]);
    expect(match.lines[0]).toMatchObject({ receiptQty: 400 });
  });
});
