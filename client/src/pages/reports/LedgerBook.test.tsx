import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, downloadExcel, toastError } = vi.hoisted(() => ({ get: vi.fn(), downloadExcel: vi.fn(), toastError: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
vi.mock('@/lib/exportExcel', () => ({ downloadExcel }));
vi.mock('sonner', async (importOriginal) => ({
  ...(await importOriginal<typeof import('sonner')>()),
  toast: Object.assign(vi.fn(), { error: toastError, success: vi.fn() }),
}));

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
  downloadExcel.mockReset();
  toastError.mockReset();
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
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/reports/ledger-book${search}`]}>
        <LedgerBook />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return qc;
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
    // Only first pages are counted while an account is truncated: the count is a lower bound.
    expect(screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === '3 akun · 2+ mutasi')).toBeInTheDocument();
    const kasSection = section('1.1.1 Kas Kecil');
    expect(within(kasSection).getByText('1+ mutasi')).toBeInTheDocument();
    fireEvent.click(within(kasSection).getByRole('button', { name: /Kas Kecil/ }));
    // The sentence prints (totals cover lines the printout lacks); only the button is screen-only.
    expect(within(kasSection).getByText(/Baru 1 mutasi pertama yang tampil/).closest('.no-print')).toBeNull();
    expect(within(kasSection).getByRole('button', { name: 'Muat lagi' })).toHaveClass('no-print');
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

  it('drops loaded further lines when the book is refetched with newer data', async () => {
    const qc = renderPage();
    await screen.findByText('Kas Kecil', undefined, { timeout: 5000 });
    const kasSection = section('1.1.1 Kas Kecil');
    fireEvent.click(within(kasSection).getByRole('button', { name: /Kas Kecil/ }));
    fireEvent.click(within(kasSection).getByRole('button', { name: 'Muat lagi' }));
    expect(await within(kasSection).findByText('Mutasi k2')).toBeInTheDocument();

    // A line dated after page 1 is posted: the book's totals move, page 1 and its cursor do not.
    const kasNow = { ...kas, totalDebit: 110 * JT, closingBalance: 520 * JT };
    const kasPage2Now = { ...kasPage2, entries: [...kasPage2.entries, entry('k3', '2405-03-25', 10 * JT, 0, 520 * JT)], totalDebit: 110 * JT, closingBalance: 520 * JT };
    get.mockImplementation(async (url: string, opts?: { params?: Record<string, string> }) => {
      const params = opts?.params ?? {};
      if (url === '/reports/ledger-detail') return { data: kasPage2Now };
      return params.accountCursor === 'page-2'
        ? { data: { accounts: [hpp, old], truncated: false, nextAccountCursor: null } }
        : { data: { accounts: [kasNow], truncated: true, nextAccountCursor: 'page-2' } };
    });
    await act(() => qc.invalidateQueries({ queryKey: ['ledger-book'] }));
    await waitFor(() => expect(within(kasSection).queryByText('Mutasi k2')).not.toBeInTheDocument());
    expect(within(kasSection).getByRole('button', { name: 'Muat lagi' })).toBeInTheDocument();

    fireEvent.click(within(kasSection).getByRole('button', { name: 'Muat lagi' }));
    expect(await within(kasSection).findByText('Mutasi k3')).toBeInTheDocument();
    const rows = bodyCells(within(kasSection).getByRole('table'));
    expect(rows.map((r) => r.at(-1))).toEqual(['500.000.000', '600.000.000', '510.000.000', '520.000.000']);
    expect(within(kasSection).getByText('3 mutasi')).toBeInTheDocument();
  });

  it('has the server build the Excel file, for the period and the search of the page (finding 73)', async () => {
    renderPage('?startDate=2405-03-01&endDate=2405-03-31&q=beban');
    await screen.findByText('Beban Pokok', undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Ekspor Excel/ }));
    await waitFor(() => expect(downloadExcel).toHaveBeenCalledWith(
      '/reports/ledger-book/export', { startDate: '2405-03-01', endDate: '2405-03-31', search: 'beban' }, 'Buku-Besar-2405-03-01-sd-2405-03-31',
    ));
    // The further lines of a long account are not read into the browser first.
    expect(get.mock.calls.filter(([url]) => url === '/reports/ledger-detail')).toEqual([]);
  });

  it('says so when the file cannot be made', async () => {
    downloadExcel.mockRejectedValue(new Error('500'));
    renderPage();
    await screen.findByText('Beban Pokok', undefined, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: /Ekspor Excel/ }));
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
  });
});
