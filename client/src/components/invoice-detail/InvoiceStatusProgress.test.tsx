import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { InvoiceStatusProgress } from './InvoiceStatusProgress';

const base = { isSales: true, status: 'Paid', isOverdue: false, paidAmount: 9_000_000, grandTotal: 14_760_225, paidPct: 61, outstanding: 0, paidFromCash: 4_000_000, paidFromDeposit: 5_000_000 };

describe('InvoiceStatusProgress', () => {
  it('names what a return settled, next to the money received', () => {
    const { container } = render(<InvoiceStatusProgress {...base} paidFromReturns={5_760_225} />);
    expect(container.textContent).toMatch(/Tunai\/Bank: Rp\s?4\.000\.000/);
    expect(container.textContent).toMatch(/Retur: Rp\s?5\.760\.225/);
    expect(screen.getByRole('progressbar').firstElementChild).toHaveClass('bg-success');
  });

  it('shows no payment block for a cancelled invoice', () => {
    render(<InvoiceStatusProgress {...base} status="Cancelled" />);
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/terbayar/)).toBeNull();
    expect(screen.getByText('Dibatalkan')).toBeInTheDocument();
  });
});
