// Employee of the advance rows on the review page (E8-R11, plan step 10 PR-10.E3): choose, save, assign.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const draft = (status: string, rows: object[], attachments: object[] = []) => ({
  id: 'd-1', draftNumber: 'DKB-202612-0001', status, title: 'Buku kas', entryDate: '2026-12-10', cashAccountId: 'a-kas',
  cashAccount: { id: 'a-kas', accountNumber: '1.1.1', name: 'Kas' }, openingBalance: null, closingBalance: null,
  source: 'manual', sourceRef: null, sourceNote: null, createdVia: 'ui', createdBy: null, lastError: null, postedAt: null, rows, attachments,
});
const employees = [{ id: 'u-andi', fullName: 'Andi', isActive: true, cashBookRemaining: 0, openRequests: [] }];

function renderPage(detail: object) {
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/employees')) return { data: { data: employees, total: 1, page: 1, limit: 200 } };
    if (url.endsWith('/accounts')) return { data: { accounts: [], cashAccounts: [], rules: { advanceAccountId: 'a-adv' }, limits: {} } };
    if (url.startsWith('/attachments/')) return { data: [{ id: 'f-1', fileName: 'nota.jpg', mimeType: 'image/webp', fileSize: 2048 }] };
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

describe('CashBookDraftReview: attachments of the rows (13.F2)', { timeout: 20_000 }, () => {
  const onRow = [{ id: 'f-1', rowId: 'r1', fileName: 'nota.jpg' }];
  const open = async () => fireEvent.click(await screen.findByRole('button', { name: 'Lampiran baris 1 (1 berkas)' }));

  it('shows the photo of a row while it is reviewed, and takes another one', async () => {
    renderPage(draft('Draft', [row({})], onRow));
    await open();
    expect(await screen.findByText('nota.jpg')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/attachments/cash_book_draft_row/r1');
    post.mockResolvedValue({ data: [] });
    fireEvent.change(screen.getByLabelText('Pilih file lampiran', { exact: false }), { target: { files: [new File(['x'], 'struk.jpg', { type: 'image/jpeg' })] } });
    await waitFor(() => expect(post).toHaveBeenCalledWith('/attachments/upload', expect.any(FormData), expect.anything()));
    expect((post.mock.calls[0][1] as FormData).get('referenceType')).toBe('cash_book_draft_row');
  });

  it('opens the files of a posted row from its journal, without changing them', async () => {
    renderPage(draft('Posted', [row({ journalEntryId: 'j-1', journalNumber: 'JV-1' })], onRow));
    await open();
    expect(await screen.findByText('nota.jpg')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/attachments/journal/j-1');
    expect(screen.getByRole('dialog')).toHaveTextContent('JV-1');
    expect(screen.queryByRole('button', { name: /Hapus/ })).not.toBeInTheDocument();
  });

  it('says that discarding the draft keeps them', async () => {
    renderPage(draft('Draft', [row({})], onRow));
    fireEvent.click(await screen.findByRole('button', { name: /^Buang/ }));
    expect(await screen.findByText('Lampiran barisnya (1 berkas) tetap tersimpan di draft yang dibuang.')).toBeInTheDocument();
  });
});

describe('CashBookDraftReview: emptied dates (S14 #9)', { timeout: 20_000 }, () => {
  it.each([
    ['row', () => screen.findByLabelText('Tanggal baris 1')],
    ['page', () => screen.findByLabelText('Tanggal halaman')],
  ])('an emptied %s date shows the stored date again before the draft can be posted', async (_name, find) => {
    renderPage({ ...draft('Draft', [row({ rowDate: '2026-11-15' })]), entryDate: '2026-11-15' });
    const input = await find();
    input.focus();
    fireEvent.change(input, { target: { value: '' } });
    expect(input).toHaveValue('');
    const postButton = screen.getByRole('button', { name: /^Posting/ });
    postButton.focus();
    fireEvent.click(postButton);
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(input).toHaveValue('15/11/2026');
    expect(put).not.toHaveBeenCalled();
  });
});

describe('CashBookDraftReview: an amount that cannot be read (2)', { timeout: 20_000 }, () => {
  const amount = () => screen.findByLabelText<HTMLInputElement>('Nominal keluar baris 1');

  it('"post the valid rows only" does not post the old amount', async () => {
    post.mockRejectedValue({ response: { data: { error: 'Baris 1 belum lengkap' } } });
    renderPage(draft('Draft', [row({ txnType: 'biaya' })]));
    fireEvent.click(await screen.findByRole('button', { name: /^Posting/ }));
    const dialog = await screen.findByRole('alertdialog').catch(() => screen.findByRole('dialog'));
    fireEvent.click(within(dialog).getByRole('button', { name: /^Posting/ }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    // The refusal closes the question by itself, or the reason stays hidden behind it (audit 26).
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    const partial = await screen.findByRole('button', { name: 'Posting baris yang valid saja' });
    fireEvent.change(await amount(), { target: { value: '1,500' } });
    fireEvent.click(partial);
    await new Promise((r) => setTimeout(r, 20));
    expect(post).toHaveBeenCalledTimes(1);
    expect(await amount()).toHaveValue('1,500');
  });

  it('an amount emptied key by key goes back to what it was, not to its first digit', async () => {
    renderPage(draft('Draft', [row({ txnType: 'biaya', amount: 48_000 })]));
    const input = await amount();
    const backspace = (value: string) => fireEvent.input(input, { target: { value }, inputType: 'deleteContentBackward' });
    input.focus();
    for (const text of ['4.800', '480', '48', '4', '']) backspace(text);
    expect(input).toHaveValue('');
    fireEvent.blur(input);
    expect(input).toHaveValue('48.000');
    fireEvent.click(screen.getByRole('button', { name: /^Simpan/ }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/cash-book-drafts/d-1/rows', { rows: [{ id: 'r1', amount: 48_000 }] }));
  });

  it('a typed 0 goes back to the amount before it, also after text that could not be read', async () => {
    renderPage(draft('Draft', [row({ txnType: 'biaya', amount: 48_000 })]));
    const input = await amount();
    const type = (value: string) => fireEvent.change(input, { target: { value } });
    type('5');
    type('5,5,5');
    fireEvent.blur(input);
    expect(input).toHaveValue('5,5,5');
    type('0');
    fireEvent.blur(input);
    expect(input).toHaveValue('48.000');
    type('50000');
    fireEvent.blur(input);
    expect(input).toHaveValue('50.000');
  });

  it('stays on the screen under "only rows to review"', async () => {
    renderPage(draft('Draft', [row({ needsReview: false })]));
    fireEvent.change(await amount(), { target: { value: '1,500' } });
    fireEvent.click(screen.getByRole('switch'));
    expect(await amount()).toHaveValue('1,500');
  });
});

describe('CashBookDraftReview: a row date that is not a date (9)', { timeout: 20_000 }, () => {
  it('stays on the screen under "only rows to review", so it still stops the post', async () => {
    renderPage(draft('Draft', [row({ needsReview: false }), row({ id: 'r2', idx: 2, needsReview: false })]));
    const date = () => screen.findByLabelText('Tanggal baris 1');
    fireEvent.change(await date(), { target: { value: '31/11/2026' } });
    fireEvent.click(screen.getByRole('switch'));
    expect(await date()).toHaveValue('31/11/2026');
    expect(screen.queryByLabelText('Tanggal baris 2')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Posting/ }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(await date()).toHaveFocus();

    fireEvent.change(await date(), { target: { value: '30/11/2026' } });
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.queryByLabelText('Tanggal baris 1')).not.toBeInTheDocument();
  });
});

describe('CashBookDraftReview: small things (81) and the same row again (61)', { timeout: 20_000 }, () => {
  it('a posted draft locks the cash account and counts the posted rows', async () => {
    renderPage(draft('Posted', [row({ journalEntryId: 'j-1', journalNumber: 'JV-1' })]));
    expect(await screen.findByLabelText('Akun kas / bank')).toBeDisabled();
    expect(screen.queryByRole('combobox', { name: /Akun kas/ })).not.toBeInTheDocument();
    expect(screen.getByText('1 sudah diposting')).toBeInTheDocument();
    expect(screen.queryByText(/akan diposting/)).not.toBeInTheDocument();
    expect(screen.getByText('10 Des 2026')).toBeInTheDocument();
  });

  it('shows the cents of a balance difference', async () => {
    renderPage({ ...draft('Draft', [row({ amount: 50_000.5 })]), openingBalance: 100_000, closingBalance: 50_000 });
    const note = (await screen.findByText(/Saldo akhir tidak cocok/)).closest('p')!;
    expect(note).toHaveTextContent(/Rp\s?49\.999,50/);
    expect(note).toHaveTextContent(/selisih Rp\s?0,50/);
  });

  it('names the earlier entry of a repeated row, on the row and before posting', async () => {
    renderPage(draft('Draft', [
      row({ id: 'r1', idx: 1, isDuplicate: true, duplicateOf: 'DKB-7' }),
      row({ id: 'r2', idx: 2, isDuplicate: true, duplicateOf: 'DKB-8', duplicateRef: 'JV-5/DKB-8' }),
    ]));
    expect(await screen.findByText('Duplikat? Sama dengan DKB-7')).toBeInTheDocument();
    expect(screen.getByText('Sudah di buku besar? JV-5/DKB-8')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Posting/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('1 baris sama dengan baris di DKB-7.');
    expect(dialog).toHaveTextContent('mungkin sudah tercatat (JV-5/DKB-8) dan ditolak saat posting');
  });

  it('names a posted row with the same day and amount but another text, on the row and before posting', async () => {
    renderPage(draft('Draft', [
      row({ id: 'r1', idx: 1, similarPosted: 'JV-1/DKB-1' }),
      row({ id: 'r2', idx: 2, similarPosted: 'JV-2/DKB-1', skip: true }),
    ]));
    expect(await screen.findByText('Mirip JV-1/DKB-1: tanggal & nominal sama')).toBeInTheDocument();
    expect(screen.queryByText(/Mirip JV-2/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Posting/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('1 baris punya tanggal, arah, dan nominal yang sama dengan baris yang sudah diposting (JV-1/DKB-1), hanya keterangannya berbeda.');
  });

  it('names a row dated in the future before posting (28)', async () => {
    renderPage(draft('Draft', [row({ id: 'r1', idx: 1, rowDate: '2099-12-24' }), row({ id: 'r2', idx: 2, rowDate: '2099-12-24' })]));
    fireEvent.click(await screen.findByRole('button', { name: /^Posting/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getAllByText(/^Tanggal 24 Des 2099 belum terjadi/)).toHaveLength(1);
  });
});
