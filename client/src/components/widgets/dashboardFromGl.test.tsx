import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import i18n from '@/i18n';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));
vi.mock('../../lib/api', () => ({ default: { get } }));

import TopCustomers from './TopCustomers';
import TopVendors from './TopVendors';
import ExpenseBreakdown from './ExpenseBreakdown';
import FinancialRatios from './FinancialRatios';

function renderWidget(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<MemoryRouter><QueryClientProvider client={client}>{ui}</QueryClientProvider></MemoryRouter>);
}

const period = { startDate: '2415-07-01', endDate: '2415-07-31' };

beforeEach(async () => {
  await i18n.changeLanguage('id');
  get.mockReset();
});

describe('dashboard widgets read the ledger figures (E2-R23)', () => {
  it('top Customers asks for the selected period and shows a net negative in parentheses', async () => {
    get.mockResolvedValue({ data: [
      { rank: 1, partyId: 'c1', partyName: 'PT Satu', total: 5_000_000, documents: 10_000_000, returns: 5_000_000 },
      { rank: 2, partyId: 'c2', partyName: 'PT Dua', total: -1_000_000, documents: 0, returns: 1_000_000 },
    ] });
    renderWidget(<TopCustomers {...period} />);
    expect(await screen.findByText('PT Satu')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/dashboard/top-customers', { params: period });
    expect(screen.getByText(/\(Rp\s?1\.000\.000\)/)).toBeInTheDocument();
    expect(screen.getByText('DPP penjualan dikurangi retur, pada periode terpilih')).toBeInTheDocument();
  });

  it('top Suppliers asks for the selected period', async () => {
    get.mockResolvedValue({ data: [] });
    renderWidget(<TopVendors {...period} />);
    await waitFor(() => expect(get).toHaveBeenCalledWith('/dashboard/top-vendors', { params: period }));
    expect(await screen.findByText('Tidak ada Invoice pembelian pada periode ini.')).toBeInTheDocument();
  });

  it('expense breakdown leaves a net-credit account out of the donut and names it below', async () => {
    get.mockResolvedValue({ data: [
      { accountId: 'a1', accountName: 'Beban Listrik', accountNumber: '6.1', amount: 3_000_000 },
      { accountId: 'a2', accountName: 'Beban Sewa', accountNumber: '6.2', amount: -2_000_000 },
    ] });
    renderWidget(<ExpenseBreakdown {...period} />);
    expect(await screen.findByText(/1 akun beban bersaldo kredit \(\(Rp\s?2\.000\.000\)\) tidak tampil di diagram/)).toBeInTheDocument();
    expect(screen.queryByText('Beban Sewa')).not.toBeInTheDocument();
    // The chart's text alternative describes the one slice drawn, not the net of both rows.
    expect(screen.getByRole('img', { name: /total Rp\s?3\.000\.000, 1 akun\./ })).toBeInTheDocument();
  });

  it('financial ratios warn about accounts without a current / non-current group', async () => {
    get.mockResolvedValue({ data: {
      currentRatio: 1.5, debtToEquity: 0.25, debtToAsset: 0.2, totalAssets: 2e9, totalLiabilities: 4e8, totalEquity: -1e8,
      currentAssets: 6e8, currentLiabilities: 4e8, unclassifiedAccounts: 2, asOf: '2415-04-30',
    } });
    renderWidget(<FinancialRatios />);
    expect(await screen.findByText('2 akun belum diklasifikasi lancar/tidak lancar')).toBeInTheDocument();
    expect(screen.getByText('1,50x')).toBeInTheDocument();
  });
});
