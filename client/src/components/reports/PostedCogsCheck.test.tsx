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
  sources: [
    { source: 'InventoryTrueUp', amount: 5_000 }, { source: 'Other', amount: 10_000 }, { source: 'SalesInvoice', amount: 600_000 },
    { source: 'SomethingNew', amount: 0 },
  ],
  ...over,
});

describe('PostedCogsCheck (E3-R14)', () => {
  it('lists the COGS account rows by origin and the difference as information', async () => {
    await i18n.changeLanguage('id');
    render(<PostedCogsCheck check={check()} />);
    expect(screen.getByRole('status')).toHaveTextContent('Cek terhadap akun HPP');
    expect(screen.getByText('Lainnya (jurnal manual, dll.)')).toBeInTheDocument();
    expect(screen.getByText('Penjualan (Invoice)')).toBeInTheDocument();
    expect(screen.getByText('Koreksi nilai saat batal/ubah dokumen')).toBeInTheDocument();
    // An origin without its own label gets a translated generic label with its code.
    expect(screen.getByText('Asal lain (SomethingNew)')).toBeInTheDocument();
    expect(screen.getByText('Selisih (akun HPP − laporan)').nextElementSibling).toHaveTextContent('15.000');
  });

  it('warns when the sales COGS journals differ from the stock-out values, and lists mismatched invoices', async () => {
    await i18n.changeLanguage('en');
    render(<PostedCogsCheck check={check({ salesDifference: -1_200_000 })} meta={{ invoiceTotalMismatch: ['SI-1', 'SI-2'] }} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('differ by (1,200,000)');
    expect(alert).toHaveTextContent('SI-1, SI-2');
  });

  it('warns about old invoices whose header VAT was posted as revenue, with the amount left out', async () => {
    await i18n.changeLanguage('id');
    render(<PostedCogsCheck check={check()} meta={{ headerTaxInRevenue: [{ invoiceNumber: 'SI-OLD-1', amount: 110_000 }] }} />);
    expect(screen.getByRole('alert')).toHaveTextContent('SI-OLD-1 (110.000)');
  });

  it('names the VAT of a delivered rest that is not charged as an origin', async () => {
    await i18n.changeLanguage('id');
    render(<PostedCogsCheck check={check({ sources: [{ source: 'DeliveryRestVat', amount: 396_000 }] })} />);
    expect(screen.getByText('PPN sisa Surat Jalan yang tidak ditagih')).toBeInTheDocument();
  });

  it('renders nothing before the report has loaded', () => {
    const { container } = render(<PostedCogsCheck check={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
