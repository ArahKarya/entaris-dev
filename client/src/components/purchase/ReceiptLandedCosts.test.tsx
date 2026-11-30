import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { ReceiptLandedCosts, type ReceiptLineWithLanded } from './ReceiptLandedCosts';

const lines: ReceiptLineWithLanded[] = [
  {
    id: 'gri-1', itemName: 'Gabah',
    landedAllocations: [
      {
        id: 'a1', basis: 'DPP', amount: '3000000', isCancelled: false, revision: null, purchaseInvoiceItem: { itemName: 'Angkut gabah' },
        purchaseInvoice: { id: 'pi-b', invoiceNumber: 'PI-202611-0009', status: 'Submitted', supplier: { id: 'b', name: 'Angkutan B' } },
      },
      {
        id: 'a2', basis: 'QTY', amount: '500000', isCancelled: true, revision: { seq: 2 }, purchaseInvoiceItem: null,
        purchaseInvoice: { id: 'pi-c', invoiceNumber: 'PI-202611-0010', status: 'Cancelled', supplier: { id: 'c', name: 'Angkutan C' } },
      },
    ],
  },
  { id: 'gri-2', itemName: 'Karung', landedAllocations: [] },
];

describe('ReceiptLandedCosts (E5-R14)', () => {
  it('shows the landed cost an STT takes, the active total and the cancel block', () => {
    render(<ReceiptLandedCosts lines={lines} />);
    const table = screen.getByRole('region', { name: 'Tabel biaya perolehan yang diterima STT' });
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(within(rows[1]).getByText('PI-202611-0009')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Angkutan B')).toBeInTheDocument();
    expect(within(rows[1]).getByText('Angkut gabah')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Biaya lain')).toBeInTheDocument();
    expect(within(rows[2]).getByText('(revisi 2)')).toBeInTheDocument();
    expect(within(rows[2]).getByText('Dibatalkan')).toBeInTheDocument();
    expect(screen.getByText(/Total aktif: Rp\s?3\.000\.000\. Selama ada yang aktif/)).toBeInTheDocument();
  });

  it('renders nothing when no line takes landed cost', () => {
    const { container } = render(<ReceiptLandedCosts lines={[{ id: 'gri-2', itemName: 'Karung' }]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
