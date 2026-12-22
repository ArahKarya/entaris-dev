import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, exportToExcel } = vi.hoisted(() => ({ get: vi.fn(), exportToExcel: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('@/lib/exportExcel', () => ({ exportToExcel }));

import LedgerBook from './LedgerBook';

// E2-R17 / G-47 / G-68: GET /reports/ledger-book answers one page of accounts, each with its first
// page of lines from the opening balance; the page walks every account page, shows the opening as the
// first row, flags group and inactive accounts, loads further lines per account through
// GET /reports/ledger-detail, and the Excel export walks every line page.

const JT = 1_000_000;
type Entry = { id: string; date: string; debit: number; credit: number; description: string; referenceType: string; runningBalance: number };
const entry = (id: string, day: string, debit: number, credit: number, runningBalance: number): Entry => ({
  id, date: `${day}T00:00:00.000Z`, debit, credit, description: `Mutasi ${id}`, referenceType: 'JournalEntry', runningBalance,
});
const account = (accountId: string, accountNumber: string, accountName: string, f: Record<string, unknown> = {}) => ({
  accountId, accountNumber, accountName, rootType: 'ASSET', isGroup: false, isActive: true,
  openingBalance: 0, pageOpeningBalance: 0, entries: [] as Entry[], totalDebit: 0, totalCredit: 0, closingBalance: 0,
  truncated: false, nextCursor: null as string | null, ...f,
});

// Kas: opening 500 jt, March Dr 100 jt / Cr 90 jt -> closing 510 jt; the book page holds the first line only.
const kas = account('kas', '1.1.1', 'Kas Kecil', {
  openingBalance: 500 * JT, pageOpeningBalance: 500 * JT,
  entries: [entry('k1', '2405-03-05', 100 * JT, 0, 600 * JT)],
  totalDebit: 100 * JT, totalCredit: 90 * JT, closingBalance: 510 * JT, truncated: true, nextCursor: 'kas-2',
});
const kasPage2 = { ...kas, pageOpeningBalance: 600 * JT, entries: [entry('k2', '2405-03-20', 0, 90 * JT, 510 * JT)], truncated: false, nextCursor: null };
const hpp = account('hpp', '5', 'Beban Pokok', { rootType: 'EXPENSE', isGroup: true, entries: [entry('h1', '2405-03-10', 30 * JT, 0, 30 * JT)], totalDebit: 30 * JT, closingBalance: 30 * JT });
const old = account('old', '6.99', 'Beban Lama', { rootType: 'EXPENSE', isActive: false, openingBalance: 4 * JT, pageOpeningBalance: 4 * JT, closingBalance: 4 * JT });

beforeEach(() => {
  get.mockReset();
  exportToExcel.mockReset();
  get.mockImplementation(async (url: string, opts?: { params?: Record<string, string> }) => {
    const params = opts?.params ?? {};
    if (url === '/reports/ledger-detail' && params.accountId === 'kas' && params.cursor === 'kas-2') return { data: kasPage2 };
    if (url !== '/reports/ledger-book') return { data: {} };
    return params.accountCursor === 'page-2'
      ? { data: { accounts: [hpp, old], truncated: false, nextAccountCursor: null } }
      : { data: { accounts: [kas], truncated: true, nextAccountCursor: 'page-2' } };
  });
});

function renderPage(search = '?startDate=2405-03-01&endDate=2405-03-31') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/reports/ledger-book${search}`]}>
        <LedgerBook />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const section = (label: string) => screen.getByLabelText(label, { selector: 'section' });
/** Text of every body row's cells (th and td), in order. */
const bodyCells = (table: HTMLElement) =>
  [...table.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent?.trim()));

describe('LedgerBook page', () => {
  it('loads every account page', async () => {
    renderPage('');
    expect(await screen.findByText('Kas Kecil', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText('Beban Pokok')).toBeInTheDocument();
    const calls = get.mock.calls.filter(([url]) => url === '/reports/ledger-book');
    expect(calls.map(([, opts]) => opts.params.accountCursor ?? null)).toEqual([null, 'page-2']);
  });

  it('flags group and inactive accounts with a badge', async () => {
    renderPage();
    await screen.findByText('Beban Pokok', undefined, { timeout: 5000 });
    expect(within(section('5 Beban Pokok')).getByText('Akun grup')).toBeInTheDocument();
    expect(within(section('6.99 Beban Lama')).getByText('Nonaktif')).toBeInTheDocument();
    expect(within(section('1.1.1 Kas Kecil')).queryByText('Akun grup')).not.toBeInTheDocument();
    expect(within(section('1.1.1 Kas Kecil')).queryByText('Nonaktif')).not.toBeInTheDocument();
  });

  it('shows the opening balance as the first row, also for an account without lines in the range', async () => {
    renderPage();
    await screen.findByText('Kas Kecil', undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Buka Semua/ }));
    const kasRows = bodyCells(within(section('1.1.1 Kas Kecil')).getByRole('table'));
    expect(kasRows[0]).toEqual(['Saldo Awal', '500.000.000']);
    expect(kasRows[1]?.slice(-3)).toEqual(['100.000.000', '—', '600.000.000']);
    const oldRows = bodyCells(within(section('6.99 Beban Lama')).getByRole('table'));
    expect(oldRows[0]).toEqual(['Saldo Awal', '4.000.000']);
  });

  it('says the account is truncated and loads the next lines from its cursor', async () => {
    renderPage();
    await screen.findByText('Kas Kecil', undefined, { timeout: 5000 });
    expect(screen.getByText(/1 akun punya mutasi lebih banyak dari yang tampil/)).toBeInTheDocument();
    const kasSection = section('1.1.1 Kas Kecil');
    expect(within(kasSection).getByText('1+ mutasi')).toBeInTheDocument();
    fireEvent.click(within(kasSection).getByRole('button', { name: /Kas Kecil/ }));
    expect(within(kasSection).getByText(/Baru 1 mutasi pertama yang tampil/)).toBeInTheDocument();
    expect(within(kasSection).queryByText('Mutasi k2')).not.toBeInTheDocument();

    fireEvent.click(within(kasSection).getByRole('button', { name: 'Muat lagi' }));
    expect(await within(kasSection).findByText('Mutasi k2')).toBeInTheDocument();
    const detail = get.mock.calls.filter(([url]) => url === '/reports/ledger-detail');
    expect(detail.map(([, opts]) => opts.params)).toEqual([
      { accountId: 'kas', startDate: '2405-03-01', endDate: '2405-03-31', cursor: 'kas-2' },
    ]);
    const rows = bodyCells(within(kasSection).getByRole('table'));
    expect(rows.map((r) => r.at(-1))).toEqual(['500.000.000', '600.000.000', '510.000.000']);
    await waitFor(() => expect(within(kasSection).queryByRole('button', { name: 'Muat lagi' })).not.toBeInTheDocument());
    expect(within(kasSection).getByText('2 mutasi')).toBeInTheDocument();
  });

  it('exports every line to Excel, walking the truncated account cursor in the largest pages', async () => {
    renderPage();
    await screen.findByText('Beban Pokok', undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Ekspor Excel/ }));
    await waitFor(() => expect(exportToExcel).toHaveBeenCalledTimes(1));
    const detail = get.mock.calls.filter(([url]) => url === '/reports/ledger-detail');
    expect(detail.map(([, opts]) => opts.params)).toEqual([
      { accountId: 'kas', startDate: '2405-03-01', endDate: '2405-03-31', cursor: 'kas-2', limit: '5000' },
    ]);
    const [rows] = exportToExcel.mock.calls[0] as [Record<string, string | number>[]];
    const kasRows = rows.filter((r) => Object.values(r)[0] === '1.1.1');
    expect(kasRows.map((r) => Object.values(r).at(-1))).toEqual([500 * JT, 600 * JT, 510 * JT, 510 * JT]);
    // Opening, lines and total per account plus a blank separator: Kas 2 lines, HPP 1, Beban Lama 0.
    expect(rows).toHaveLength(5 + 4 + 3);
  });
});
