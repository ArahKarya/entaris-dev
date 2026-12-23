// Employee of the advance rows on the review page (E8-R11, plan step 10 PR-10.E3): choose, save, assign.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get, post, put, patch, perms } = vi.hoisted(() => ({
  get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), perms: { caps: [] as string[] },
}));
vi.mock('@/lib/api', () => ({ default: { get, post, put, patch, defaults: {} } }));
vi.mock('@/lib/permissions', () => ({ can: () => true, cap: (name: string) => perms.caps.includes(name) }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { CashBookDraftReview } from './CashBookDraftReview';

const row = (over: object) => ({
  id: 'r1', idx: 1, rowDate: '2026-12-10', description: 'Kasbon Andi', amount: 500_000, direction: 'keluar', txnType: 'uang_muka',
  accountId: 'a-adv', accountCode: '1.5.6', accountLabel: '1.5.6 Uang Muka Karyawan', confidence: 1, needsReview: true, reason: 'karyawan belum dipilih',
  isDuplicate: false, duplicateRef: null, duplicateAckAt: null, duplicateAckByName: null,
  employeeId: null, employeeName: null, suggestedEmployee: null, paymentRequestId: null, paymentRequestNumber: null,
  skip: false, userEdited: false, journalEntryId: null, journalNumber: null, postedAt: null, error: null, ...over,
});
const draft = (status: string, rows: object[]) => ({
  id: 'd-1', draftNumber: 'DKB-202612-0001', status, title: 'Buku kas', entryDate: '2026-12-10', cashAccountId: 'a-kas',
  cashAccount: { id: 'a-kas', accountNumber: '1.1.1', name: 'Kas' }, openingBalance: null, closingBalance: null,
  source: 'manual', sourceRef: null, sourceNote: null, createdVia: 'ui', createdBy: null, lastError: null, postedAt: null, rows,
});
const employees = [{ id: 'u-andi', fullName: 'Andi', isActive: true, cashBookRemaining: 0, openRequests: [] }];

function renderPage(detail: object) {
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/employees')) return { data: { data: employees, total: 1, page: 1, limit: 200 } };
    if (url.endsWith('/accounts')) return { data: { accounts: [], cashAccounts: [], rules: { advanceAccountId: 'a-adv' }, limits: {} } };
    return { data: url === '/coa/flat' ? [] : detail };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/cash-book-drafts/d-1']}>
        <Routes><Route path="/cash-book-drafts/:id" element={<CashBookDraftReview />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeAll(() => {
  // jsdom lacks these; cmdk and Radix popper use them.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  perms.caps = [];
  [get, post, put, patch].forEach((fn) => fn.mockReset());
  put.mockResolvedValue({ data: {} });
});

describe('CashBookDraftReview: employee of advance rows', { timeout: 20_000 }, () => {
  it('saves the chosen employee with the row', async () => {
    renderPage(draft('Draft', [row({})]));
    fireEvent.click(await screen.findByRole('combobox', { name: 'Karyawan baris 1' }));
    fireEvent.click(await screen.findByRole('option', { name: /Andi/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Simpan/ }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/cash-book-drafts/d-1/rows', { rows: [{ id: 'r1', employeeId: 'u-andi' }] }));
  });

  it('lets a doc.cancel holder set the employee of a row on a posted draft', async () => {
    perms.caps = ['doc.cancel'];
    renderPage(draft('Posted', [row({ journalEntryId: 'j-1', journalNumber: 'JV-1' })]));
    fireEvent.click(await screen.findByRole('button', { name: 'Tetapkan karyawan baris 1' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('DKB-202612-0001 #1');
    expect(screen.queryByRole('button', { name: 'Kasbon dibelanjakan' })).not.toBeInTheDocument();
  });

  it('only shows the row on a posted draft without that right', async () => {
    renderPage(draft('Posted', [row({ journalEntryId: 'j-1', journalNumber: 'JV-1' })]));
    expect(await screen.findByText('Karyawan belum dipilih')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Tetapkan karyawan/ })).not.toBeInTheDocument();
  });
});
