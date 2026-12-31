import { describe, expect, it } from 'vitest';
import { toProformaPrefill } from './proforma-prefill';

const line = { itemName: 'Beras', quantity: '10', unit: 'Kg', rate: '10000', discount: '0' };

describe('toProformaPrefill', () => {
  it('gives every line the PPN rate of a Sales Order that has it on the header', () => {
    const p = toProformaPrefill({ kind: 'salesOrder', document: { id: 'so-1', soNumber: 'PSN-1', taxPct: '11', potongan: '500', grandTotal: '110500', items: [line, line] } });
    expect(p.items.map((i: { taxPct: string }) => i.taxPct)).toEqual(['11', '11']);
    expect(p).toMatchObject({ salesOrderId: 'so-1', quotationId: null, potongan: '500', source: { kind: 'salesOrder', number: 'PSN-1', total: 110500 } });
  });

  it('takes the PPN of every line of a Sales Order that has it there', () => {
    const p = toProformaPrefill({ kind: 'salesOrder', document: { id: 'so-1', soNumber: 'PSN-1', taxPct: '0', items: [{ ...line, taxPct: '11' }, { ...line, taxPct: '0' }] } });
    expect(p.items).toMatchObject([{ taxPct: '11' }, { taxPct: '0' }]);
  });

  it('takes the PPh of every line of a Sales Order', () => {
    const p = toProformaPrefill({ kind: 'salesOrder', document: { id: 'so-1', soNumber: 'PSN-1', taxPct: '11', items: [{ ...line, pphPct: '2' }, { ...line, pphPct: '0' }] } });
    expect(p.items).toMatchObject([{ taxPct: '11', pphPct: '2' }, { taxPct: '11', pphPct: '0' }]);
  });

  it('keeps the PPN and PPh per line of a quotation', () => {
    const p = toProformaPrefill({
      kind: 'quotation', document: { id: 'q-1', quotationNumber: 'QO-1', taxPct: '0', grandTotal: '1', items: [{ ...line, taxPct: '11', pphPct: '2' }, { ...line, taxPct: '0' }] },
    });
    expect(p.items).toMatchObject([{ taxPct: '11', pphPct: '2' }, { taxPct: '0' }]);
    expect(toProformaPrefill({ kind: 'quotation', document: { id: 'q-1', date: '2026-01-02', items: [{ ...line, vatStatus: 'TAXABLE' }] } })).toMatchObject({ sourceDate: '2026-01-02', items: [{ vatStatus: 'TAXABLE' }] });
    expect(p).toMatchObject({ quotationId: 'q-1', salesOrderId: null, source: { number: 'QO-1' } });
  });
});
