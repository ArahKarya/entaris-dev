import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InvoiceRevisionHistory, type InvoiceRevisionEntry } from './InvoiceRevisionHistory';

const revisions: InvoiceRevisionEntry[] = [
  {
    id: 'r1', seq: 1, reason: 'Supplier mengoreksi harga final', totalDelta: '500000', status: 'Active', isLegacy: false,
    createdAt: '2026-11-30T03:00:00Z', journalEntry: { entryNumber: 'JV-PI-202611-0001-REV-1' }, user: { fullName: 'Admin' },
    lines: [{ itemId: 'l1', itemName: 'Gabah', revised: true, old: { rate: '6000' }, new: { rate: '6500' } }],
  },
  {
    id: 'r0', seq: 2, reason: 'Revisi lama', totalDelta: '-4000', status: 'Cancelled', isLegacy: true,
    createdAt: '2026-10-20T03:00:00Z', journalEntry: null, user: null, lines: [],
  },
];

describe('InvoiceRevisionHistory', () => {
  it('lists each revision with its journal, lines and status', () => {
    render(<InvoiceRevisionHistory revisions={revisions} />);
    expect(screen.getByText('Riwayat revisi harga')).toBeInTheDocument();
    expect(screen.getByText('JV-PI-202611-0001-REV-1')).toBeInTheDocument();
    expect(screen.getByText('Supplier mengoreksi harga final')).toBeInTheDocument();
    expect(screen.getByText(/6\.000 → 6\.500/)).toBeInTheDocument();
    expect(screen.getByText('Dibatalkan')).toBeInTheDocument();
    expect(screen.getByText('Versi lama')).toBeInTheDocument();
  });

  it('renders nothing without revisions', () => {
    const { container } = render(<InvoiceRevisionHistory revisions={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
