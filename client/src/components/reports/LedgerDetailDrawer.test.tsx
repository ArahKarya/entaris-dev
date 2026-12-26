import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ can: () => true }));
vi.mock('@/components/JournalDetailDrawer', () => ({ default: ({ journalEntryId }: { journalEntryId: string | null }) => (journalEntryId ? <p>jurnal terbuka: {journalEntryId}</p> : null) }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

import LedgerDetailDrawer from './LedgerDetailDrawer';

// E2-R17 / G-46: the account drawer starts from the opening balance, keeps the running balance across
// ledger-detail pages and offers "load more" while the account is truncated.

const JT = 1_000_000;
const line = (id: string, day: string, debit: number, credit: number, runningBalance: number) => ({
  id, date: `${day}T00:00:00.000Z`, day, debit, credit, description: `Mutasi ${id}`,
  referenceType: 'JournalEntry', referenceId: `je-${id}`, entryNumber: `JV-${id}`, runningBalance,
});
const page = (f: Record<string, unknown>) => ({
  accountId: 'kas', accountNumber: '1.1.1', accountName: 'Kas Kecil', rootType: 'ASSET', isGroup: false, isActive: true,
  openingBalance: 500 * JT, pageOpeningBalance: 500 * JT, entries: [], totalDebit: 100 * JT, totalCredit: 90 * JT,
  closingBalance: 510 * JT, truncated: false, nextCursor: null, ...f,
});

beforeEach(() => {
  get.mockReset();
});

function renderDrawer(accountId = 'kas') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <LedgerDetailDrawer isOpen onClose={() => {}} accountId={accountId} accountName="Kas Kecil" startDate="2405-03-01" endDate="2405-03-31" />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const bodyRows = () =>
  [...document.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent?.replace(/^Rp\s*/, '').trim()));

describe('LedgerDetailDrawer', () => {
  it('starts from the opening balance and loads the next page from the cursor', async () => {
    get.mockImplementation(async (_url: string, opts: { params: Record<string, string> }) =>
      opts.params.cursor === 'c2'
        ? { data: page({ pageOpeningBalance: 600 * JT, entries: [line('k2', '2405-03-20', 0, 90 * JT, 510 * JT)] }) }
        : { data: page({ entries: [line('k1', '2405-03-05', 100 * JT, 0, 600 * JT)], truncated: true, nextCursor: 'c2' }) },
    );
    renderDrawer();
    expect(await screen.findByText('Mutasi k1', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(bodyRows()[0]).toEqual(['Saldo Awal', '500.000.000']);
    expect(screen.getByText(/Baru 1 mutasi pertama yang tampil/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Muat lagi' }));
    expect(await screen.findByText('Mutasi k2')).toBeInTheDocument();
    expect(bodyRows().map((r) => r.at(-1))).toEqual(['500.000.000', '600.000.000', '510.000.000']);
    expect(screen.queryByRole('button', { name: 'Muat lagi' })).not.toBeInTheDocument();
    const foot = [...document.querySelectorAll('tfoot th, tfoot td')].map((c) => c.textContent?.replace(/^Rp\s*/, '').trim());
    expect(foot).toEqual(['Total Mutasi', '100.000.000', '90.000.000', '510.000.000']);
    expect(get.mock.calls.map(([, opts]) => opts.params)).toEqual([
      { accountId: 'kas', startDate: '2405-03-01', endDate: '2405-03-31' },
      { accountId: 'kas', startDate: '2405-03-01', endDate: '2405-03-31', cursor: 'c2' },
    ]);
  });

  it('shows an account with an opening balance and no line in the range instead of the empty state', async () => {
    get.mockResolvedValue({ data: page({ totalDebit: 0, totalCredit: 0, closingBalance: 500 * JT }) });
    renderDrawer();
    expect(await screen.findByText('Saldo Awal', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.queryByText('Tidak ada transaksi pada periode ini')).not.toBeInTheDocument();
  });

  it('marks a negative opening and closing balance with (CR), not with colour alone', async () => {
    get.mockResolvedValue({ data: page({
      openingBalance: -5 * JT, pageOpeningBalance: -5 * JT, entries: [line('b1', '2405-03-05', 2 * JT, 0, -3 * JT)],
      totalDebit: 2 * JT, totalCredit: 0, closingBalance: -3 * JT,
    }) });
    renderDrawer();
    expect(await screen.findByText('Mutasi b1', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(bodyRows().map((r) => r.at(-1))).toEqual(['5.000.000 (CR)', '3.000.000 (CR)']);
    const foot = [...document.querySelectorAll('tfoot td')].map((c) => c.textContent?.replace(/^Rp\s*/, '').trim());
    expect(foot.at(-1)).toBe('3.000.000 (CR)');
  });

  it('49: a debit balance of a credit account reads (DR), a credit balance carries no mark', async () => {
    get.mockResolvedValue({ data: page({
      rootType: 'REVENUE', openingBalance: 2 * JT, pageOpeningBalance: 2 * JT, entries: [line('r1', '2405-03-05', 3 * JT, 0, -1 * JT)],
      totalDebit: 3 * JT, totalCredit: 0, closingBalance: -1 * JT,
    }) });
    renderDrawer();
    expect(await screen.findByText('Mutasi r1', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(bodyRows().map((r) => r.at(-1))).toEqual(['2.000.000', '1.000.000 (DR)']);
  });

  it('48: a line shows its journal number, which opens that journal over the report', async () => {
    get.mockResolvedValue({ data: page({ entries: [line('k1', '2405-03-05', 100 * JT, 0, 600 * JT)] }) });
    renderDrawer();
    fireEvent.click(await screen.findByRole('button', { name: 'Buka jurnal JV-k1' }, { timeout: 5000 }));
    expect(screen.getByText('jurnal terbuka: je-k1')).toBeInTheDocument();
    expect(screen.queryByText('JournalEntry')).not.toBeInTheDocument();
  });

  it('prints the truncation sentence and hides only the load-more button', async () => {
    get.mockResolvedValue({ data: page({ entries: [line('k1', '2405-03-05', 100 * JT, 0, 600 * JT)], truncated: true, nextCursor: 'c2' }) });
    renderDrawer();
    const sentence = await screen.findByText(/Baru 1 mutasi pertama yang tampil/, undefined, { timeout: 5000 });
    expect(sentence.closest('.no-print')).toBeNull();
    expect(screen.getByRole('button', { name: 'Muat lagi' })).toHaveClass('no-print');
  });

  it('keeps the empty state for an account without opening and lines', async () => {
    get.mockResolvedValue({ data: page({ openingBalance: 0, pageOpeningBalance: 0, totalDebit: 0, totalCredit: 0, closingBalance: 0 }) });
    renderDrawer();
    expect(await screen.findByText('Tidak ada transaksi pada periode ini', undefined, { timeout: 5000 })).toBeInTheDocument();
  });
});
