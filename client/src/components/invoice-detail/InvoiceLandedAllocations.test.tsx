import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InvoiceLandedAllocations, type InvoiceLandedAllocation } from './InvoiceLandedAllocations';

const target = (supplierId: string, supplierName: string) => ({
  id: 'gri-1', itemName: 'Gabah', quantity: '10000', unit: 'Kg',
  goodsReceipt: { id: 'stt-1', sttNumber: 'STT-202611-0007', date: '2026-11-10T00:00:00.000Z', supplier: { id: supplierId, name: supplierName } },
});

const allocations: InvoiceLandedAllocation[] = [
  { id: 'a1', purchaseInvoiceItemId: 'line-haul', basis: 'QTY', basisValue: '10000', amount: '3000000', isCancelled: false, revision: null, goodsReceiptItem: target('farmer-a', 'Petani A') },
  { id: 'a2', purchaseInvoiceItemId: null, basis: 'DPP', basisValue: '50000000', amount: '25000', isCancelled: true, revision: { seq: 1 }, goodsReceiptItem: target('hauler-b', 'Angkutan B') },
];

describe('InvoiceLandedAllocations (E5-R14)', () => {
  it('lists each allocation with its STT, Supplier, basis and status', () => {
    render(<InvoiceLandedAllocations allocations={allocations} items={[{ id: 'line-haul', itemName: 'Angkut gabah' }]} partyId="hauler-b" />);
    expect(screen.getByText('Alokasi biaya perolehan')).toBeInTheDocument();
    expect(screen.getByText(/Aktif: Rp\s?3\.000\.000/)).toBeInTheDocument();
    expect(screen.getByText(/Angkut gabah →/)).toBeInTheDocument();
    expect(screen.getByText(/Biaya lain →/)).toBeInTheDocument();
    // Only the farmer's STT is another Supplier's.
    expect(screen.getAllByText('Supplier lain')).toHaveLength(1);
    expect(screen.getByText(/Dasar qty: 10\.000 Kg/)).toBeInTheDocument();
    expect(screen.getByText(/Dasar DPP: Rp\s?50\.000\.000/)).toBeInTheDocument();
    expect(screen.getByText('Revisi 1')).toBeInTheDocument();
    expect(screen.getByText('Dibatalkan')).toBeInTheDocument();
  });

  it('renders nothing without allocations', () => {
    const { container } = render(<InvoiceLandedAllocations allocations={[]} items={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
