import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('@/components/reports/LedgerDetailDrawer', () => ({ default: () => null }));

import TrialBalance from './TrialBalance';

// E2-R17 / G-69: the page shows opening, movement and closing per account, and the totals and the
// "not balanced" notice come from the server over every account, so a search never changes them.

const JT = 1_000_000;
const row = (id: string, accountNumber: string, name: string, f: Partial<Record<string, number | boolean>>) => ({
  id, accountNumber, name, accountType: 'ASSET', isGroup: false, isActive: true,
  openingDebit: 0, openingCredit: 0, debit: 0, credit: 0, closingDebit: 0, closingCredit: 0, ...f,
});

const report = (balanced: boolean) => ({
  rows: [
    row('kas', '1.1.1', 'Kas', { openingDebit: 500 * JT, debit: 100 * JT, credit: 90 * JT, closingDebit: 510 * JT }),
    row('modal', '3.1', 'Modal', { openingCredit: 500 * JT, closingCredit: 500 * JT }),
    row('jual', '4.1', 'Penjualan', { credit: 100 * JT, closingCredit: 100 * JT }),
    row('hpp', '5', 'Beban Pokok', { isGroup: true, debit: 90 * JT, closingDebit: 90 * JT }),
  ],
  totals: balanced
    ? { openingDebit: 500 * JT, openingCredit: 500 * JT, debit: 190 * JT, credit: 190 * JT, closingDebit: 600 * JT, closingCredit: 600 * JT }
    : { openingDebit: 500 * JT, openingCredit: 500 * JT, debit: 190 * JT, credit: 180 * JT, closingDebit: 600 * JT, closingCredit: 590 * JT },
  balanced,
});

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/reports/trial-balance?startDate=2404-03-01&endDate=2404-03-31']}>
        <TrialBalance />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function mockReport(body: ReturnType<typeof report>) {
  get.mockReset();
  get.mockImplementation(async (url: string) => (url === '/reports/trial-balance' ? { data: body } : { data: {} }));
}

const footerCells = () => {
  const foot = screen.getByRole('table').querySelector('tfoot')!;
  return within(foot as HTMLElement).getAllByRole('cell').map((c) => c.textContent?.replace(/^Rp\s*/, ''));
};

beforeEach(() => mockReport(report(true)));

describe('TrialBalance page', () => {
  it('shows opening, movement and closing columns, and flags a group account', async () => {
    renderPage();
    const kas = (await screen.findByRole('button', { name: /Kas/ }, { timeout: 5000 })).closest('tr')!;
    const cells = within(kas).getAllByRole('cell').map((c) => c.textContent?.replace(/^Rp\s*/, ''));
    expect(cells.slice(-6)).toEqual(['500.000.000', '—', '100.000.000', '90.000.000', '510.000.000', '—']);
    expect(screen.getByRole('columnheader', { name: 'Awal Debit (Rp)' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Akhir Kredit (Rp)' })).toBeInTheDocument();
    expect(screen.getByText('Beban Pokok (grup)')).toBeInTheDocument();
  });

  it('searching "Kas" narrows the rows but keeps the server totals and shows no "not balanced" notice', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Kas/ }, { timeout: 5000 });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Cari akun atau nomor' }), { target: { value: 'Kas' } });
    await screen.findByText('Total semua akun');
    expect(screen.queryByText('Modal')).not.toBeInTheDocument();
    expect(screen.queryByText(/Neraca tidak seimbang/)).not.toBeInTheDocument();
    expect(footerCells().slice(-6)).toEqual(['500.000.000', '500.000.000', '190.000.000', '190.000.000', '600.000.000', '600.000.000']);
  });

  it('shows the "not balanced" notice from the server flag with the closing difference', async () => {
    mockReport(report(false));
    renderPage();
    const notice = await screen.findByText(/Neraca tidak seimbang/, {}, { timeout: 5000 });
    expect(notice.textContent).toContain('10.000.000');
  });
});
