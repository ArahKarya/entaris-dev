import { beforeAll, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const vat = { ppnKeluaran: 183_920, ppnMasukan: 528_000, pph: null, net: -344_080 };
vi.mock('@/lib/api', () => ({ default: { get: vi.fn(async () => ({ data: { months: [{ month: '2026-11', ...vat }], totals: vat, glCheck: {
  output: { accounts: [{ accountNumber: '2.2.1', name: 'PPN Keluaran' }], report: 183_920, gl: 183_920, difference: 0 },
  input: { accounts: [{ accountNumber: '1.5.3', name: 'PPN Masukan' }], report: 528_000, gl: 0, difference: 528_000 },
} } })) } }));

vi.mock('@/lib/permissions', () => ({ can: () => true }));

import TaxReport from './TaxReport';

const show = () => render(
  <MemoryRouter initialEntries={['/reports/tax?startDate=2026-11-10&endDate=2026-12-31']}>
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TaxReport />
    </QueryClientProvider>
  </MemoryRouter>,
);

describe('TaxReport: PPh (S14 #8)', () => {
  beforeAll(async () => { await i18n.loadNamespaces('reports'); });

  it.each([['id', 'PPh belum dihitung'], ['en', 'PPh not calculated']])('%s: says PPh is not calculated instead of Rp 0', async (lang, text) => {
    await i18n.changeLanguage(lang);
    show();
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
    expect(await screen.findAllByRole('table')).not.toHaveLength(0);
    expect(screen.queryByRole('columnheader', { name: 'PPh' })).toBeNull();
    expect(screen.queryByText(/^Rp\s*0$/)).toBeNull();
    await i18n.changeLanguage('id');
  });
});

describe('TaxReport: the ledger beside the invoices (96)', () => {
  it('compares both sides with the PPN accounts and says where purchase PPN went', async () => {
    show();
    const row = (await screen.findByText('1.5.3 PPN Masukan')).closest('tr')!;
    expect(row).toHaveTextContent('528.0000528.000');
    expect(screen.getByText(/masuk ke biaya atau nilai persediaan/)).toBeInTheDocument();
    expect(screen.queryByText(/retur penjualan/)).toBeNull();
  });

  it('a month leads to its sales and purchase invoices, within the chosen range', async () => {
    show();
    expect(await screen.findByRole('link', { name: /^Lihat Invoice Penjualan Nov 2026/ })).toHaveAttribute('href', '/sales?startDate=2026-11-10&endDate=2026-11-30');
    expect(screen.getByRole('link', { name: /^Lihat Invoice Pembelian Nov 2026/ })).toHaveAttribute('href', '/purchase?startDate=2026-11-10&endDate=2026-11-30');
  });
});
