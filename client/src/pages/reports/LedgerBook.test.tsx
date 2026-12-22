import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));

import LedgerBook from './LedgerBook';

// E2-R17 / G-68: GET /reports/ledger-book answers one page of accounts; the page walks every
// account page so no account is left out of the list.

const JT = 1_000_000;
const account = (accountId: string, accountNumber: string, accountName: string, closingBalance: number) => ({
  accountId, accountNumber, accountName, rootType: 'ASSET', isGroup: false, isActive: true,
  openingBalance: 0, pageOpeningBalance: 0, entries: [], totalDebit: 0, totalCredit: 0, closingBalance,
  truncated: false, nextCursor: null,
});

beforeEach(() => {
  get.mockReset();
  get.mockImplementation(async (url: string, opts?: { params?: Record<string, string> }) => {
    if (url !== '/reports/ledger-book') return { data: {} };
    return opts?.params?.accountCursor === 'page-2'
      ? { data: { accounts: [account('hpp', '5', 'Beban Pokok', 30 * JT)], truncated: false, nextAccountCursor: null } }
      : { data: { accounts: [account('kas', '1.1.1', 'Kas Kecil', 510 * JT)], truncated: true, nextAccountCursor: 'page-2' } };
  });
});

describe('LedgerBook page', () => {
  it('loads every account page', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/reports/ledger-book']}>
          <LedgerBook />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Kas Kecil', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText('Beban Pokok')).toBeInTheDocument();
    const calls = get.mock.calls.filter(([url]) => url === '/reports/ledger-book');
    expect(calls.map(([, opts]) => opts.params.accountCursor ?? null)).toEqual([null, 'page-2']);
  });
});
