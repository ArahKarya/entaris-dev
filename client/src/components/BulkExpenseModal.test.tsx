// Owner decision #6 (E2-R4): bulk expense rows never send the party on the expense line; a party is
// only allowed on receivable/payable lines. Its name goes into the narration and line description.
// On a debit account with a party role (partyRole from /coa/flat) the party stays on the line.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18n from '@/i18n';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ default: { get, post } }));
vi.mock('../lib/attachments', () => ({ uploadAttachments: vi.fn(), pickAttachments: (files: File[]) => ({ accepted: files, problems: [] }) }));
vi.mock('sonner', () => ({ toast: { warning: vi.fn(), error: vi.fn() } }));

// Native selects instead of the Radix/cmdk picker, labelled by their placeholder.
vi.mock('./purchase-cash/OptionPicker', () => ({
  OptionPicker: ({ value, onChange, options, placeholder, emptyLabel, disabled }: any) => (
    <select aria-label={placeholder} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      <option value="">{emptyLabel ?? ''}</option>
      {options.map((o: any) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}));

const supplier = { id: 's1', name: 'CV Bengkel Jaya', partyType: 'Supplier' };
vi.mock('@/hooks/usePartyPicker', () => ({
  usePartyPicker: ({ selectedId }: { selectedId?: string | null } = {}) => ({
    pickerProps: { options: [{ value: supplier.id, label: supplier.name }], onSearchChange: () => {}, loading: false },
    options: [],
    parties: [supplier],
    selectedParty: selectedId === supplier.id ? supplier : null,
    total: 1,
    isLoading: false,
  }),
}));

import { toast } from 'sonner';
import BulkExpenseModal from './BulkExpenseModal';

// Typed keys are not needed here; the test only reads back what the component renders.
const tf = i18n.getFixedT(null, 'finance') as unknown as (key: string, opts?: Record<string, unknown>) => string;

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  const accounts = [
    { id: 'exp', accountNumber: '6.16', name: 'Beban Perbaikan', accountType: 'EXPENSE', isGroup: false },
    { id: 'cash', accountNumber: '1.1.1', name: 'Kas Kecil', accountType: 'ASSET', isGroup: false },
    { id: 'ap', accountNumber: '2.1.1', name: 'Hutang Usaha', accountType: 'LIABILITY', isGroup: false, partyRole: 'AP' },
  ];
  // GET /coa/flat?rule=payment_account lists the CASH-mapped accounts only (E2-R19).
  get.mockImplementation(async (_url: string, config?: { params?: { rule?: string } }) => ({
    data: { data: config?.params?.rule === 'payment_account' ? accounts.filter((a) => a.id === 'cash') : accounts },
  }));
  post.mockResolvedValue({ data: { id: 'je-1' } });
});

describe('BulkExpenseModal', () => {
  it('sends no partyId on any line and puts the row party name in the narration and descriptions', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><BulkExpenseModal isOpen onClose={vi.fn()} /></QueryClientProvider>);

    const cash = await screen.findByLabelText(tf('bulkExpenseModal.cashPlaceholder'));
    await waitFor(() => expect(cash.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(cash, { target: { value: 'cash' } });
    fireEvent.change(screen.getByLabelText(tf('bulkExpenseModal.row.accountPlaceholder')), { target: { value: 'exp' } });
    fireEvent.change(screen.getByPlaceholderText(tf('bulkExpenseModal.row.descriptionPlaceholder', { n: 1 })), { target: { value: 'Servis genset' } });
    fireEvent.change(screen.getByLabelText(tf('bulkExpenseModal.row.noParty')), { target: { value: 's1' } });
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '750000' } });
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.footer.saveAll', { count: 1 }) }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const [url, body] = post.mock.calls[0];
    expect(url).toBe('/journals');
    for (const item of body.items) expect(item).not.toHaveProperty('partyId');
    const partyText = tf('bulkExpenseModal.partyValue', { name: supplier.name });
    expect(body.narration).toContain(partyText);
    expect(body.items.map((i: any) => i.description)).toEqual([`Servis genset - ${partyText}`, `Servis genset - ${partyText}`]);
    expect(body.items[0]).toMatchObject({ accountId: 'exp', debit: 750000, credit: 0 });
    expect(body.items[1]).toMatchObject({ accountId: 'cash', debit: 0, credit: 750000 });
  });

  it('keeps partyId on a payable debit line (party role) and leaves the party out of the text', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><BulkExpenseModal isOpen onClose={vi.fn()} /></QueryClientProvider>);

    const cash = await screen.findByLabelText(tf('bulkExpenseModal.cashPlaceholder'));
    await waitFor(() => expect(cash.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(cash, { target: { value: 'cash' } });
    fireEvent.change(screen.getByLabelText(tf('bulkExpenseModal.row.accountPlaceholder')), { target: { value: 'ap' } });
    fireEvent.change(screen.getByPlaceholderText(tf('bulkExpenseModal.row.descriptionPlaceholder', { n: 1 })), { target: { value: 'Pelunasan tagihan' } });
    fireEvent.change(screen.getByLabelText(tf('bulkExpenseModal.row.noParty')), { target: { value: 's1' } });
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '5000000' } });
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.footer.saveAll', { count: 1 }) }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const body = post.mock.calls[0][1];
    expect(body.items[0]).toMatchObject({ accountId: 'ap', partyId: 's1', debit: 5000000, credit: 0 });
    expect(body.items[1]).not.toHaveProperty('partyId');
    expect(body.items.map((i: any) => i.description)).toEqual(['Pelunasan tagihan', 'Pelunasan tagihan']);
  });

  it('shows the register warnings of every posted row, under one toast id for the same text', async () => {
    const warning = 'Akun 1.7.3 Akumulasi Penyusutan Mesin harus sama dengan register Aset Tetap';
    post.mockResolvedValue({ data: { id: 'je-1', warnings: [warning] } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><BulkExpenseModal isOpen onClose={vi.fn()} /></QueryClientProvider>);

    const cash = await screen.findByLabelText(tf('bulkExpenseModal.cashPlaceholder'));
    await waitFor(() => expect(cash.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(cash, { target: { value: 'cash' } });
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.addRow') }));
    for (const [i, text] of ['Susut genset', 'Susut mesin'].entries()) {
      fireEvent.change(screen.getAllByLabelText(tf('bulkExpenseModal.row.accountPlaceholder'))[i], { target: { value: 'exp' } });
      fireEvent.change(screen.getByPlaceholderText(tf('bulkExpenseModal.row.descriptionPlaceholder', { n: i + 1 })), { target: { value: text } });
      fireEvent.change(screen.getAllByPlaceholderText('0')[i], { target: { value: '1000' } });
    }
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.footer.saveAll', { count: 2 }) }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(2));
    expect(vi.mocked(toast.warning).mock.calls).toEqual([[warning, { id: warning }], [warning, { id: warning }]]);
  });

  it('PR-8.C4: each row posts its journal under its own key, and a row that failed keeps its key on retry', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={qc}><BulkExpenseModal isOpen onClose={vi.fn()} /></QueryClientProvider>);

    const cash = await screen.findByLabelText(tf('bulkExpenseModal.cashPlaceholder'));
    await waitFor(() => expect(cash.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(cash, { target: { value: 'cash' } });
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.addRow') }));
    const accounts = screen.getAllByLabelText(tf('bulkExpenseModal.row.accountPlaceholder'));
    const amounts = screen.getAllByPlaceholderText('0');
    for (const [i, text] of ['Servis genset', 'Ganti oli'].entries()) {
      fireEvent.change(accounts[i], { target: { value: 'exp' } });
      fireEvent.change(screen.getByPlaceholderText(tf('bulkExpenseModal.row.descriptionPlaceholder', { n: i + 1 })), { target: { value: text } });
      fireEvent.change(amounts[i], { target: { value: String(100000 * (i + 1)) } });
    }
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.footer.saveAll', { count: 2 }) }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));

    const keys = post.mock.calls.map((c) => c[2]?.idempotencyKey as string);
    for (const k of keys) expect(k).toMatch(/^[A-Za-z0-9:._-]{1,200}$/);
    expect(new Set(keys).size).toBe(2);
    // Same opening: the two keys share the form's key and differ only in the row part.
    expect(keys[0].split(':')[0]).toBe(keys[1].split(':')[0]);

    // The first row failed without an answer; saving again resends only it, with the same key.
    const failedKey = keys[0];
    fireEvent.click(await screen.findByRole('button', { name: tf('bulkExpenseModal.row.retry', { n: 1 }) }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(3));
    expect(post.mock.calls[2][2]).toEqual({ idempotencyKey: failedKey });
    expect(post.mock.calls[2][1]).toEqual(post.mock.calls[0][1]);
  });

  // Audit #60: a refused date could not be corrected; only closing the form (and typing all again) helped.
  it('the date and cash account can be corrected while no row is saved, and are fixed once one is', async () => {
    post.mockRejectedValueOnce({ response: { data: { error: 'Periode sudah ditutup' } } });
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><BulkExpenseModal isOpen onClose={vi.fn()} /></QueryClientProvider>);
    const cash = await screen.findByLabelText(tf('bulkExpenseModal.cashPlaceholder'));
    await waitFor(() => expect(cash.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(cash, { target: { value: 'cash' } });
    fireEvent.change(screen.getByLabelText(tf('bulkExpenseModal.row.accountPlaceholder')), { target: { value: 'exp' } });
    fireEvent.change(screen.getByPlaceholderText(tf('bulkExpenseModal.row.descriptionPlaceholder', { n: 1 })), { target: { value: 'Solar' } });
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '100000' } });
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.footer.saveAll', { count: 1 }) }));
    await screen.findByText('Periode sudah ditutup');
    await waitFor(() => expect(cash).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.row.retry', { n: 1 }) }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Periode sudah ditutup')).not.toBeInTheDocument());
    expect(cash).toBeDisabled();
  });

  // Audit #3: an incomplete row was skipped and the screen still ended on "Selesai".
  it('an incomplete row stops the save and is named; only blank rows are skipped', async () => {
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><BulkExpenseModal isOpen onClose={vi.fn()} /></QueryClientProvider>);
    const cash = await screen.findByLabelText(tf('bulkExpenseModal.cashPlaceholder'));
    await waitFor(() => expect(cash.querySelectorAll('option').length).toBeGreaterThan(1));
    fireEvent.change(cash, { target: { value: 'cash' } });
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.addRow') }));
    fireEvent.click(screen.getByRole('button', { name: tf('bulkExpenseModal.addRow') }));
    const accounts = () => screen.getAllByLabelText(tf('bulkExpenseModal.row.accountPlaceholder'));
    const text = (n: number) => screen.getByPlaceholderText(tf('bulkExpenseModal.row.descriptionPlaceholder', { n }));
    const amount = (n: number) => screen.getAllByPlaceholderText('0')[n - 1];
    fireEvent.change(accounts()[0], { target: { value: 'exp' } });
    fireEvent.change(text(1), { target: { value: 'Solar' } });
    fireEvent.change(amount(1), { target: { value: '100000' } });
    fireEvent.change(text(2), { target: { value: 'Parkir' } });
    fireEvent.change(amount(2), { target: { value: '5000' } });
    const save = () => fireEvent.click(screen.getByRole('button', { name: /Simpan Semua/ }));
    save();
    expect(await screen.findByText(`Baris 2: isi ${tf('bulkExpenseModal.columns.debitAccount')}.`)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(accounts()[1], { target: { value: 'exp' } });
    save();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: tf('bulkExpenseModal.footer.finish') })).toBeInTheDocument();
  });
});
