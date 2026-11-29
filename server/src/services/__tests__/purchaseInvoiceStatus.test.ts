import { describe, it, expect, vi } from 'vitest';
import { setPurchaseInvoiceOutstandingInTx } from '../purchaseInvoiceStatus';
import { INVOICE_OUTSTANDING_RANGE } from '../salesInvoiceStatus';

function txWith(inv: { status: string; outstanding: number; grandTotal: number }) {
  const update = vi.fn().mockResolvedValue({});
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    purchaseInvoice: { findUnique: vi.fn().mockResolvedValue({ id: 'pi', invoiceNumber: 'PI-1', ...inv }), update },
  };
  return { tx: tx as never, update };
}

describe('setPurchaseInvoiceOutstandingInTx', () => {
  it('moves outstanding and grand total and derives the status, without clamping', async () => {
    const paid = txWith({ status: 'Paid', outstanding: 0, grandTotal: 10_000_000 });
    const up = await setPurchaseInvoiceOutstandingInTx(paid.tx, 'pi', { delta: 1_000_000, grandTotalDelta: 1_000_000 });
    expect([up.outstanding.toFixed(2), up.grandTotal.toFixed(2), up.status]).toEqual(['1000000.00', '11000000.00', 'PartiallyPaid']);
    expect(paid.update).toHaveBeenCalledWith({ where: { id: 'pi' }, data: { outstanding: 1_000_000, grandTotal: 11_000_000, status: 'PartiallyPaid' } });

    const open = txWith({ status: 'Submitted', outstanding: 10_000_000, grandTotal: 10_000_000 });
    expect((await setPurchaseInvoiceOutstandingInTx(open.tx, 'pi', { delta: 500_000, grandTotalDelta: 500_000 })).status).toBe('Submitted');

    const partly = txWith({ status: 'PartiallyPaid', outstanding: 2_000_000, grandTotal: 10_000_000 });
    expect((await setPurchaseInvoiceOutstandingInTx(partly.tx, 'pi', { delta: -2_000_000, grandTotalDelta: -2_000_000 })).status).toBe('Paid');
  });

  it('refuses a result below 0 or above the grand total, and a Cancelled or Draft invoice', async () => {
    const partly = txWith({ status: 'PartiallyPaid', outstanding: 2_000_000, grandTotal: 10_000_000 });
    await expect(setPurchaseInvoiceOutstandingInTx(partly.tx, 'pi', { delta: -2_000_000.02 })).rejects.toMatchObject({ code: INVOICE_OUTSTANDING_RANGE });
    await expect(setPurchaseInvoiceOutstandingInTx(partly.tx, 'pi', { delta: 8_000_000.02 })).rejects.toMatchObject({ code: INVOICE_OUTSTANDING_RANGE });
    expect(partly.update).not.toHaveBeenCalled();
    for (const status of ['Cancelled', 'Draft']) {
      const t = txWith({ status, outstanding: 0, grandTotal: 1 });
      await expect(setPurchaseInvoiceOutstandingInTx(t.tx, 'pi', { delta: 0 })).rejects.toMatchObject({ code: INVOICE_OUTSTANDING_RANGE });
    }
  });
});
