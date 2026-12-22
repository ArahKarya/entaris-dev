import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import { PostedCogsCheck, type PostedCogsGlCheck } from './PostedCogsCheck';

const check = (over: Partial<PostedCogsGlCheck> = {}): PostedCogsGlCheck => ({
  glCogs: 615_000,
  salesGlCogs: 600_000,
  reportCogs: 600_000,
  difference: 15_000,
  salesDifference: 0,
  sources: [{ source: 'Other', amount: 15_000 }, { source: 'SalesInvoice', amount: 600_000 }, { source: 'PurchaseLandedCost', amount: 0 }],
  ...over,
});

describe('PostedCogsCheck (E3-R14)', () => {
  it('lists the COGS account rows by origin and the difference as information', async () => {
    await i18n.changeLanguage('id');
    render(<PostedCogsCheck check={check()} />);
    expect(screen.getByRole('status')).toHaveTextContent('Cek terhadap akun HPP');
    expect(screen.getByText('Lainnya (jurnal manual, dll.)')).toBeInTheDocument();
    expect(screen.getByText('Penjualan (Invoice)')).toBeInTheDocument();
    // An origin without its own label is shown as the server sent it.
    expect(screen.getByText('PurchaseLandedCost')).toBeInTheDocument();
    expect(screen.getByText('Selisih (akun HPP − laporan)').nextElementSibling).toHaveTextContent('15.000');
  });

  it('warns when the sales COGS journals differ from the stock-out values, and lists mismatched invoices', async () => {
    await i18n.changeLanguage('en');
    render(<PostedCogsCheck check={check({ salesDifference: -1_200_000 })} mismatch={['SI-1', 'SI-2']} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('differ by (1,200,000)');
    expect(alert).toHaveTextContent('SI-1, SI-2');
  });

  it('renders nothing before the report has loaded', () => {
    const { container } = render(<PostedCogsCheck check={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
