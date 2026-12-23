// "Saldo Uang Muka" tab (E8-R11, plan step 10 PR-10.E3): balances per day and employee, opening balances.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, post, patch, perms } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), patch: vi.fn(), perms: { caps: [] as string[], journal: true },
}));
vi.mock('@/lib/api', () => ({ default: { get, post, patch, defaults: {} } }));
vi.mock('@/lib/permissions', () => ({ can: (module: string) => module !== 'journal' || perms.journal, cap: (name: string) => perms.caps.includes(name) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AdvanceBalancesTab } from './AdvanceBalancesTab';
import { documentLink, type AdvanceBalances, type AdvanceDocument } from './advance-balances';

const doc = (over: Partial<AdvanceDocument>): AdvanceDocument => ({
  source: 'REQUEST', id: 'pr-1', number: 'PB-202612-0001', journalEntryId: 'j-1', day: '2026-12-01', description: 'Survei lokasi',
  amount: 5_000_000, remaining: 5_000_000, ageDays: 22, settlementStatus: 'OPEN', ...over,
});

const balances = (over: Partial<AdvanceBalances> = {}): AdvanceBalances => ({
  data: [
    {
      employeeId: null, name: null, isActive: null, balance: 2_000_000, requestBalance: 0, cashBookBalance: 2_000_000, oldestDays: 40,
      documents: [doc({ source: 'CASH_BOOK', id: 'row-1', number: 'DKB-202611-0001 #3', description: 'Kasbon Budi', amount: 2_000_000, remaining: 2_000_000, settlementStatus: null })],
    },
    {
      employeeId: 'u-andi', name: 'Andi', isActive: true, balance: 8_000_000, requestBalance: 5_000_000, cashBookBalance: 3_000_000, oldestDays: 90,
      documents: [
        doc({ source: 'OPENING', id: 'op-1', number: null, journalEntryId: null, description: 'Sebelum go-live', amount: 3_000_000, remaining: 3_000_000, settlementStatus: null }),
        doc({}),
      ],
    },
  ],
  total: 2, page: 1, limit: 25, asOf: '2026-12-23',
  totals: { balance: 10_000_000, requestBalance: 5_000_000, cashBookBalance: 5_000_000 },
  accounts: [{ accountId: 'a', accountNumber: '1.5.6', name: 'Uang Muka Karyawan', gl: 10_000_000, register: 10_000_000, difference: 0, note: null }],
  ...over,
});
const employees = [{ id: 'u-andi', fullName: 'Andi', isActive: true, cashBookRemaining: 0, openRequests: [] }];

let served = balances();
function renderTab() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter><AdvanceBalancesTab /></MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  // jsdom lacks these; cmdk and Radix popper use them.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  served = balances();
  perms.caps = ['doc.cancel', 'journal.control'];
  perms.journal = true;
  get.mockReset().mockImplementation(async (url: string) =>
    ({ data: url.endsWith('/employees') ? { data: employees, total: 1, page: 1, limit: 200 } : served }));
  post.mockReset().mockResolvedValue({ data: {} });
  patch.mockReset().mockResolvedValue({ data: { employeeName: 'Andi' } });
});

/** Longer than the 1 s default: role queries are slow on a busy machine. */
const WAIT = { timeout: 10_000 };
const openRow = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name }, WAIT));
  return screen.findByRole('dialog', {}, WAIT);
};

describe('AdvanceBalancesTab', { timeout: 20_000 }, () => {
  it('lists the balance per employee and matches it with the general ledger', async () => {
    renderTab();
    expect(await screen.findByText('Andi')).toBeInTheDocument();
    expect(screen.getByText('Tanpa karyawan')).toBeInTheDocument();
    expect(screen.getByText(/1\.5\.6 Uang Muka Karyawan: buku besar Rp\s?10\.000\.000 sama dengan/)).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/payment-requests/advances', { params: { page: 1, limit: 25 } });
  });

  it('names a difference and its reason', async () => {
    served = balances({ accounts: [{ accountId: 'a', accountNumber: '1.5.6', name: 'Uang Muka Karyawan', gl: 12_000_000, register: 10_000_000, difference: 2_000_000, note: 'sharedAccount' }] });
    renderTab();
    expect(await screen.findByText(/selisih Rp\s?2\.000\.000\. Akun ini juga dipakai peran akun sistem lain\./)).toBeInTheDocument();
  });

  it('asks for the balances of the chosen day', async () => {
    renderTab();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Per tanggal' }), { target: { value: '31/12/2025' } });
    await waitFor(() => expect(get).toHaveBeenCalledWith('/payment-requests/advances', { params: { page: 1, limit: 25, asOf: '2025-12-31' } }));
  });

  it('gives an old cash book row its employee', async () => {
    renderTab();
    const dialog = await openRow('Tanpa karyawan');
    expect(within(dialog).getByRole('link', { name: 'DKB-202611-0001 #3' })).toHaveAttribute('href', '/gl?q=DKB-202611-0001%20%233%3A');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Tetapkan karyawan DKB-202611-0001 #3' }));
    fireEvent.click(await screen.findByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: /Andi/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/cash-book-drafts/rows/row-1/employee', { employeeId: 'u-andi' }));
  });

  it('shows a cash book number without a link to someone who may not open the journal', async () => {
    perms.caps = [];
    perms.journal = false;
    renderTab();
    const dialog = await openRow('Tanpa karyawan');
    expect(within(dialog).getByText('DKB-202611-0001 #3')).toBeInTheDocument();
    expect(within(dialog).queryByRole('link')).not.toBeInTheDocument();
  });

  it('cancels an opening balance with a reason', async () => {
    renderTab();
    const dialog = await openRow('Andi');
    expect(within(dialog).getByRole('link', { name: 'PB-202612-0001' })).toHaveAttribute('href', '/payment-requests/pr-1');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Batalkan saldo awal' }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.change(within(confirm).getByRole('textbox'), { target: { value: 'Salah orang' } });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Batalkan saldo awal' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payment-requests/advances/openings/op-1/cancel', { reason: 'Salah orang' }));
  });

  it('registers an opening balance; the day stays with the server unless it is filled in', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Saldo awal karyawan' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('combobox'));
    fireEvent.click(await screen.findByRole('option', { name: /Andi/ }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Jumlah/ }), { target: { value: '2.900.000' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(
      '/payment-requests/advances/openings', { employeeId: 'u-andi', amount: 2_900_000 }, { idempotencyKey: expect.any(String) },
    ));
  });

  it('offers no change without the rights, and no ledger to someone who sees only their own', async () => {
    perms.caps = [];
    served = balances({ accounts: null });
    renderTab();
    const dialog = await openRow('Andi');
    expect(within(dialog).queryByRole('button', { name: 'Batalkan saldo awal' })).not.toBeInTheDocument();
    expect(screen.queryByText('Saldo awal karyawan')).not.toBeInTheDocument();
    expect(screen.queryByText(/buku besar/)).not.toBeInTheDocument();
  });
});

describe('documentLink', () => {
  it('has no target for an opening balance', () => {
    expect(documentLink(doc({ source: 'OPENING', number: null }))).toBeNull();
  });
});
