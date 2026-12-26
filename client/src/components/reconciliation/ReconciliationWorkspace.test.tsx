import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, getSuggestions, patch, post, remove, toastError } = vi.hoisted(() => ({
  get: vi.fn(), getSuggestions: vi.fn(), patch: vi.fn(), post: vi.fn(), remove: vi.fn(), toastError: vi.fn(),
}));
vi.mock('@/lib/api', () => ({
  default: { get: (url: string, config?: unknown) => (url.endsWith('/suggestions') ? getSuggestions : get)(url, config), patch, post, delete: remove },
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError, info: vi.fn() } }));

import i18n from '@/i18n';
import { formatDate } from '@/lib/format';
import { ReconciliationWorkspace } from './ReconciliationWorkspace';

const tf = i18n.getFixedT(null, 'finance') as unknown as (key: string, opts?: Record<string, unknown>) => string;

// E2-R21 acceptance in the client: statement of 31 Jan at 200 million, opened on 10 Feb after a
// 50 million deposit; the book balance shown is the one of 31 Jan.
const entry = (id: string, debit: string, credit = '0') => ({
  id, date: '2026-01-20T03:00:00.000Z', debit, credit, description: `Entri ${id}`, referenceType: 'JournalEntry', referenceId: `je-${id}`,
});
const draft = (over: Record<string, unknown> = {}) => ({
  id: 'rec-1',
  accountId: 'acc-1',
  account: { id: 'acc-1', name: 'Bank Uji', accountNumber: '1.1.2', balance: '250000000' },
  statementDate: '2026-01-31T00:00:00.000Z',
  statementDay: '2026-01-31',
  statementBalance: '200000000',
  bookBalance: '199000000',
  status: 'Draft',
  notes: null,
  items: [
    { id: 'it-fee', reconciliationId: 'rec-1', ledgerEntryId: null, isMatched: false, statementAmount: '5000000', statementDesc: 'Setoran kecil', statementDate: null, matchedEntryCancelled: false },
    { id: 'it-dep', reconciliationId: 'rec-1', ledgerEntryId: null, isMatched: false, statementAmount: '50000000', statementDesc: 'Setoran', statementDate: null, matchedEntryCancelled: false },
  ],
  outstandingBook: { count: 1, total: '50000000' },
  unmatchedStatement: { count: 2, total: '55000000' },
  carriedStatement: { count: 0, total: '0' },
  difference: '1000000.00',
  unmatchedLedgerEntries: [entry('e50', '50000000')],
  unmatchedTruncated: false,
  unmatchedNextCursor: null,
  ...over,
});

function renderWorkspace() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <ReconciliationWorkspace id="rec-1" canEdit onBack={vi.fn()} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const completeButton = () => screen.getByRole('button', { name: tf('reconciliationWorkspace.complete') });

beforeEach(() => {
  get.mockReset();
  patch.mockReset();
  post.mockReset();
  remove.mockReset();
  getSuggestions.mockReset();
  getSuggestions.mockResolvedValue({ data: { items: [], nextCursor: null } });
  toastError.mockReset();
});

describe('ReconciliationWorkspace as of the statement date (PR-9.B2)', () => {
  it('shows the book balance as of the statement day and the running difference to the cent', async () => {
    get.mockResolvedValue({ data: draft() });
    renderWorkspace();
    const summary = await screen.findByRole('region', { name: tf('reconciliationWorkspace.summary.label') });
    const bookLabel = within(summary).getByText(tf('reconciliationWorkspace.summary.bookAsOf', { date: formatDate('2026-01-31') }));
    const breakdown = screen.getByRole('region', { name: tf('reconciliationWorkspace.breakdown.label') });
    expect(within(breakdown).getByText(tf('reconciliationWorkspace.breakdown.outstandingBook', { count: 1 }))).toBeTruthy();
    expect(within(breakdown).getAllByText(/1[.,]000[.,]000[.,]00/).length).toBeGreaterThan(0);
    // The book figure is the one of 31 Jan (199,000,000), never today's account balance after the later deposit.
    const bookCard = bookLabel.parentElement?.parentElement as HTMLElement;
    expect(within(bookCard).getAllByText(/^Rp\s199[.,]000[.,]000$/).length).toBeGreaterThan(0);
    expect(within(breakdown).getByText(/^Rp\s199[.,]000[.,]000[.,]00$/)).toBeTruthy();
    expect(screen.queryAllByText(/250[.,]000[.,]000/)).toHaveLength(0);
  });

  it('keeps Complete disabled while the difference is not 0.00 and says why', async () => {
    get.mockResolvedValue({ data: draft() });
    renderWorkspace();
    await screen.findByText(tf('reconciliationWorkspace.completeBlocked.unbalanced'));
    expect((completeButton() as HTMLButtonElement).disabled).toBe(true);
  });

  it('completes at a 0.00 difference', async () => {
    get.mockResolvedValue({ data: draft({ difference: '0.00' }) });
    post.mockResolvedValue({ data: {} });
    renderWorkspace();
    await waitFor(() => expect((completeButton() as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(completeButton());
    fireEvent.click(await screen.findByRole('button', { name: tf('reconciliationWorkspace.completeDialog.confirm') }));
    await waitFor(() => expect(post).toHaveBeenCalledWith('/reconciliation/rec-1/complete'));
  });

  it('matches a book entry to the statement line of the same amount, not the first open line', async () => {
    get.mockResolvedValue({ data: draft() });
    patch.mockResolvedValue({ data: {} });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Entri e50/ }));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/reconciliation/rec-1/match', { itemId: 'it-dep', ledgerEntryId: 'e50' }));
  });

  it('does not send a match when no open line has the amount', async () => {
    get.mockResolvedValue({ data: draft({ items: [draft().items[0]] }) });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Entri e50/ }));
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/50[.,]000[.,]000/));
    expect(patch).not.toHaveBeenCalled();
  });

  it('reloads the figures when the entry was matched in another reconciliation meanwhile (409)', async () => {
    get.mockResolvedValue({ data: draft() });
    const message = 'Entri buku ini sudah dicocokkan di rekonsiliasi lain. Lepas pencocokan itu dulu.';
    patch.mockRejectedValue({ response: { status: 409, data: { error: message, code: 'RECON_ENTRY_ALREADY_MATCHED' } } });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Entri e50/ }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(message));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  });

  it('pages the outstanding book entries through the cursor', async () => {
    get.mockImplementation(async (_url: string, config?: { params?: { cursor?: string } }) => ({
      data: config?.params?.cursor === 'c1'
        ? draft({ unmatchedLedgerEntries: [entry('e2', '700000')] })
        : draft({ outstandingBook: { count: 2, total: '50700000' }, unmatchedTruncated: true, unmatchedNextCursor: 'c1' }),
    }));
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: tf('reconciliationWorkspace.book.loadMore') }));
    expect(await screen.findByText('Entri e2')).toBeTruthy();
    expect(get).toHaveBeenLastCalledWith('/reconciliation/rec-1', { params: { cursor: 'c1' } });
    expect(screen.getByText('Entri e50')).toBeTruthy();
    expect(screen.queryByRole('button', { name: tf('reconciliationWorkspace.book.loadMore') })).toBeNull();
  });

  it('flags a line matched to a voided entry and does not count it as matched', async () => {
    const items = [{ ...draft().items[1], isMatched: true, ledgerEntryId: 'gone', matchedEntryCancelled: true }];
    get.mockResolvedValue({ data: draft({ items }) });
    renderWorkspace();
    expect(await screen.findByText(tf('reconciliationWorkspace.matchVoidedHint'))).toBeTruthy();
    expect(screen.getByText('0 / 1')).toBeTruthy();
  });

  it('shows a Completed reconciliation with its frozen book balance and no live difference', async () => {
    get.mockResolvedValue({
      data: draft({ status: 'Completed', outstandingBook: null, unmatchedStatement: null, carriedStatement: null, difference: null }),
    });
    renderWorkspace();
    expect(await screen.findByText(tf('reconciliationWorkspace.summary.frozen'))).toBeTruthy();
    expect(screen.queryByRole('region', { name: tf('reconciliationWorkspace.breakdown.label') })).toBeNull();
    expect(screen.queryByRole('button', { name: tf('reconciliationWorkspace.complete') })).toBeNull();
  });

  const completed = (over: Record<string, unknown> = {}) =>
    draft({ status: 'Completed', outstandingBook: null, unmatchedStatement: null, carriedStatement: null, difference: null, ...over });

  it('does not present a loaded page as the outstanding total of a truncated Completed reconciliation', async () => {
    get.mockResolvedValue({ data: completed({ unmatchedTruncated: true, unmatchedNextCursor: 'c1' }) });
    renderWorkspace();
    expect(await screen.findByText(tf('reconciliationWorkspace.book.shownMore', { count: 1 }))).toBeTruthy();
    expect(screen.queryByText(tf('reconciliationWorkspace.book.unmatched', { count: 1 }), { exact: false })).toBeNull();
  });

  it('only states that a matched entry was voided when the line can no longer be changed', async () => {
    const items = [{ ...draft().items[1], isMatched: true, ledgerEntryId: 'gone', matchedEntryCancelled: true }];
    get.mockResolvedValue({ data: completed({ items }) });
    renderWorkspace();
    expect(await screen.findByText(tf('reconciliationWorkspace.matchVoidedNote'))).toBeTruthy();
    expect(screen.queryByText(tf('reconciliationWorkspace.matchVoidedHint'))).toBeNull();
    expect(screen.queryByRole('button', { name: tf('reconciliationWorkspace.unmatchLabel', { item: 'Setoran' }) })).toBeNull();
  });
});

describe('statement lines: suggestions, correction, deletion (PR-13.B5)', () => {
  const candidate = (ledgerEntryId: string, keyakinan: 'tinggi' | 'rendah') => ({ ledgerEntryId, date: '2026-01-20', description: `Entri ${ledgerEntryId}`, referenceNumber: null, keyakinan });
  const page = (items: unknown[], nextCursor: string | null = null) => ({ data: { items, nextCursor } });
  const button = (key: string, item: string) => screen.findByRole('button', { name: tf(`reconciliationWorkspace.${key}`, { item }) });

  it('shows the best suggestion of every line, reading all pages, and matches it on click', async () => {
    get.mockResolvedValue({ data: draft() });
    getSuggestions
      .mockResolvedValueOnce(page([{ itemId: 'it-fee', candidateCount: 0, candidates: [] }], 'c1'))
      .mockResolvedValue(page([{ itemId: 'it-dep', candidateCount: 2, candidates: [candidate('e50', 'rendah'), candidate('e51', 'rendah')] }]));
    patch.mockResolvedValue({ data: {} });
    renderWorkspace();
    expect(await screen.findByText(tf('reconciliationWorkspace.suggestion.none'))).toBeTruthy();
    expect(screen.getByText(tf('reconciliationWorkspace.suggestion.check', { count: 2 }), { exact: false })).toBeTruthy();
    expect(getSuggestions).toHaveBeenLastCalledWith('/reconciliation/rec-1/suggestions', { params: { limit: 500, cursor: 'c1' } });
    fireEvent.click(screen.getByText(tf('reconciliationWorkspace.suggestion.use')));
    await waitFor(() => expect(patch).toHaveBeenCalledWith('/reconciliation/rec-1/match', { itemId: 'it-dep', ledgerEntryId: 'e50' }));
    await waitFor(() => expect(getSuggestions.mock.calls.length).toBeGreaterThan(2));
  });

  it('sends only the corrected field and keeps the form open when the server refuses', async () => {
    get.mockResolvedValue({ data: draft() });
    patch.mockRejectedValueOnce({ response: { status: 500, data: { error: 'Gagal mengubah item statement.' } } }).mockResolvedValue({ data: {} });
    renderWorkspace();
    fireEvent.click(await button('editItemLabel', 'Setoran'));
    const amount = screen.getByLabelText(tf('reconciliationWorkspace.bank.amountRp'));
    const save = screen.getByRole('button', { name: tf('reconciliationWorkspace.save') }) as HTMLButtonElement;
    fireEvent.change(amount, { target: { value: '' } });
    expect(save.disabled).toBe(true);
    fireEvent.change(amount, { target: { value: '5000000.5' } });
    fireEvent.click(save);
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Gagal mengubah item statement.'));
    expect(patch).toHaveBeenCalledWith('/reconciliation/rec-1/items/it-dep', { statementAmount: 5000000.5 });
    await waitFor(() => expect(save.disabled).toBe(false));
    // A new press, not the second half of a double click.
    fireEvent.click(document.body);
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByLabelText(tf('reconciliationWorkspace.bank.amountRp'))).toBeNull());
  });

  it('does not send back an amount that someone else corrected while the form was open', async () => {
    const [fee, dep] = draft().items;
    get.mockResolvedValueOnce({ data: draft() }).mockResolvedValue({ data: draft({ items: [fee, { ...dep, statementAmount: '8000000' }] }) });
    getSuggestions.mockResolvedValue(page([{ itemId: 'it-fee', candidateCount: 1, candidates: [candidate('e5', 'tinggi')] }]));
    patch.mockResolvedValue({ data: {} });
    renderWorkspace();
    fireEvent.click(await button('editItemLabel', 'Setoran'));
    fireEvent.click(await screen.findByText(tf('reconciliationWorkspace.suggestion.use')));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    const save = screen.getByRole('button', { name: tf('reconciliationWorkspace.save') }) as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.change(screen.getByDisplayValue('Setoran'), { target: { value: 'Setoran tunai' } });
    fireEvent.click(save);
    await waitFor(() => expect(patch).toHaveBeenLastCalledWith('/reconciliation/rec-1/items/it-dep', { statementDesc: 'Setoran tunai' }));
  });

  it('deletes a line after a confirmation', async () => {
    get.mockResolvedValue({ data: draft() });
    remove.mockResolvedValue({ data: {} });
    renderWorkspace();
    fireEvent.click(await button('deleteItemLabel', 'Setoran'));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: tf('reconciliationWorkspace.deleteItemDialog.confirm') }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('/reconciliation/rec-1/items/it-dep'));
  });

  it('offers none of it on a matched line or a Completed reconciliation', async () => {
    const items = [{ ...draft().items[1], isMatched: true, ledgerEntryId: 'e50' }];
    get.mockResolvedValue({ data: draft({ items }) });
    const { unmount } = renderWorkspace();
    expect(await button('unmatchLabel', 'Setoran')).toBeTruthy();
    expect(screen.queryByRole('button', { name: tf('reconciliationWorkspace.editItemLabel', { item: 'Setoran' }) })).toBeNull();
    unmount();
    getSuggestions.mockClear();
    get.mockResolvedValue({ data: draft({ status: 'Completed', difference: null }) });
    renderWorkspace();
    await screen.findByText(tf('reconciliationWorkspace.summary.frozen'));
    expect(screen.queryByRole('button', { name: tf('reconciliationWorkspace.deleteItemLabel', { item: 'Setoran' }) })).toBeNull();
    expect(getSuggestions).not.toHaveBeenCalled();
  });
});

describe('ReconciliationWorkspace: a new line that cannot be read (2)', () => {
  it('keeps its text when the line above it is removed, and is not dropped on saving', async () => {
    get.mockResolvedValue({ data: draft() });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: tf('reconciliationWorkspace.bank.add') }));
    fireEvent.click(screen.getByRole('button', { name: tf('reconciliationWorkspace.bank.newRow') }));
    fireEvent.click(screen.getByRole('button', { name: tf('reconciliationWorkspace.bank.newRow') }));
    const amounts = () => screen.getAllByLabelText<HTMLInputElement>(tf('reconciliationWorkspace.bank.amountRp'));
    fireEvent.change(amounts()[1], { target: { value: '500' } });
    fireEvent.change(amounts()[2], { target: { value: '1.190.5' } });
    fireEvent.click(screen.getByRole('button', { name: tf('reconciliationWorkspace.bank.removeRow', { n: 1 }) }));
    expect(amounts().map((el) => el.value)).toEqual(['500', '1.190.5']);
  });
});

it('prints the full amount of a balance card once (86)', async () => {
  get.mockResolvedValue({ data: draft() });
  renderWorkspace();
  const cards = await screen.findByRole('region', { name: tf('reconciliationWorkspace.summary.label') });
  expect(within(cards).getAllByText(/^Rp\s?199\.000\.000$/)).toHaveLength(1);
  expect(within(cards).getAllByText(/^Rp\s?200\.000\.000$/)).toHaveLength(1);
});
