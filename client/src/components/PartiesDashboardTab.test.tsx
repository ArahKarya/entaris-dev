// The party book's aging bars (PR-9.A3): the headline is the server's GL total, and the adjustments
// plus the GL difference show as their own row, so the bar ties to GL AR/AP like the widget.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get } }));

import PartiesDashboardTab from './PartiesDashboardTab';

const zero = { current: 0, d30: 0, d60: 0, d90: 0, over90: 0, adjustments: 0, difference: 0, total: 0 };
const body = {
  summary: { totalCustomers: 1, totalSuppliers: 0, totalPiutang: 0, totalHutang: 0, totalCustomerDeposit: 0, totalVendorDeposit: 0 },
  topCustomers: [],
  topVendors: [],
  // 6 jt aged, a manual journal +5 jt and a GL difference +2 jt: GL AR 13 jt.
  agingPiutang: { ...zero, d30: 6_000_000, adjustments: 5_000_000, difference: 2_000_000, total: 13_000_000 },
  agingPiutangInvoices: [],
  agingHutang: zero,
  agingHutangInvoices: [],
  recentPayments: [],
};

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <PartiesDashboardTab />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  get.mockReset();
  get.mockResolvedValue({ data: body });
});

describe('PartiesDashboardTab aging', () => {
  it('heads the receivable bar with the GL total and lists adjustments and GL difference as one row', async () => {
    renderTab();
    const heading = await screen.findByRole('heading', { name: /umur piutang|receivable aging/i });
    const panel = heading.parentElement!.parentElement!;
    expect(within(heading.parentElement!).getByText(/^Rp\s?13\.000\.000$/)).toBeInTheDocument();
    const unaged = within(panel).getByText(/penyesuaian & selisih buku besar|adjustments & ledger difference/i);
    expect(within(unaged.parentElement!).getByText(/^Rp\s?7\.000\.000$/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/parties/dashboard');
  });

  it('has no adjustments row and shows no open balance when the side is all zero', async () => {
    renderTab();
    const heading = await screen.findByRole('heading', { name: /umur hutang|payable aging/i });
    const panel = heading.parentElement!.parentElement!;
    expect(within(panel).queryByText(/penyesuaian & selisih buku besar|adjustments & ledger difference/i)).toBeNull();
    expect(within(panel).getByText(/tidak ada saldo terbuka|no open balance/i)).toBeInTheDocument();
  });
});

it('prints a total short, with the full amount readable below it (41)', async () => {
  get.mockResolvedValue({ data: { ...body, summary: { ...body.summary, totalPiutang: 1_606_602_242 } } });
  renderTab();
  const card = (await screen.findByText(/^total piutang$/i)).parentElement!;
  expect(within(card).getByText(/^Rp\s?1,61\s?M$/)).toBeInTheDocument();
  expect(within(card).getByText(/^Rp\s?1\.606\.602\.242$/)).not.toHaveClass('truncate');
});
