// Employee of the advance rows in the review table, and the two dialogs around it (E8-R11, PR-10.E3).
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const { get, post, patch } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, patch, defaults: {} } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AdvanceSpentDialog } from './AdvanceSpentDialog';
import { AssignEmployeeDialog } from './AssignEmployeeDialog';
import { ReviewTable, type AdvanceProps } from './ReviewTable';
import type { DraftRow } from './cash-book';

const employees = [
  { id: 'u-andi', fullName: 'Andi', isActive: true, cashBookRemaining: 500_000, openRequests: [{ id: 'pr-1', number: 'PB-202612-0001', settlementStatus: 'OPEN' }] },
  { id: 'u-budi', fullName: 'Budi', isActive: false, cashBookRemaining: 0, openRequests: [] },
];

const row = (over: Partial<DraftRow> = {}): DraftRow => ({
  id: 'r1', idx: 1, rowDate: '2026-12-10', description: 'Kembali kasbon', amount: 600_000, direction: 'masuk', txnType: 'terima_kasbon',
  accountId: 'a-adv', accountCode: '1.5.6', accountLabel: '1.5.6 Uang Muka Karyawan', confidence: 1, needsReview: true, reason: null, isDuplicate: false,
  duplicateRef: null, duplicateAckAt: null, duplicateAckByName: null,
  employeeId: null, employeeName: null, suggestedEmployee: null, paymentRequestId: null, paymentRequestNumber: null,
  skip: false, userEdited: false, journalEntryId: null, journalNumber: null, postedAt: null, error: null, ...over,
});

const wrap = (node: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );

function renderRows(rows: DraftRow[], advances: Partial<AdvanceProps> = {}, editable = true) {
  const onEdit = vi.fn();
  wrap(
    <ReviewTable
      rows={rows} editable={editable} options={[]} optionsReady selected={new Set()} allSelected={false}
      onSelect={vi.fn()} onSelectAll={vi.fn()} onEdit={onEdit} unreadable={{}} onUnreadable={vi.fn()} onInvalidDate={vi.fn()} ledgerAck={{ onAck: null, busyId: null }}
      attachments={{ counts: new Map(), onOpen: vi.fn() }}
      advances={{ inDraft: new Map(), onAssign: null, ...advances }}
    />,
  );
  return onEdit;
}

async function pick(combobox: HTMLElement, option: RegExp) {
  fireEvent.click(combobox);
  fireEvent.click(await screen.findByRole('option', { name: option }));
}

beforeAll(() => {
  // jsdom lacks these; cmdk and Radix popper use them.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  get.mockReset().mockResolvedValue({ data: { data: employees, total: employees.length, page: 1, limit: 200 } });
  post.mockReset().mockResolvedValue({ data: {} });
  patch.mockReset().mockResolvedValue({ data: { employeeName: 'Andi' } });
});

describe('employee picker of a draft row', { timeout: 20_000 }, () => {
  it('lists the employees as of the row date and passes the choice up', async () => {
    const onEdit = renderRows([row()]);
    await pick(screen.getByRole('combobox', { name: 'Karyawan baris 1' }), /Budi.*nonaktif/);
    expect(get).toHaveBeenCalledWith('/cash-book-drafts/employees', { params: { asOf: '2026-12-10', page: 1, limit: 200 } });
    expect(onEdit).toHaveBeenCalledWith('r1', { employeeId: 'u-budi' });
  });

  it('shows what is left, a return above it, and the requests closed by their settlement', async () => {
    renderRows([row({ employeeId: 'u-andi', employeeName: 'Andi' })]);
    expect(await screen.findByText(/^Sisa kasbon Buku Kas Rp\s?500\.000$/)).toBeInTheDocument();
    expect(screen.getByText('Di atas sisa kasbon Buku Kas karyawan ini.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'PB-202612-0001' })).toHaveAttribute('href', '/payment-requests/pr-1');
  });

  it('lists a request paid without a settlement apart, with the way to open one', async () => {
    const unsettled = { id: 'pr-old', number: 'PB-202501-0009', settlementStatus: null };
    const withOpen = (openRequests: Array<{ id: string; number: string; settlementStatus: string | null }>) =>
      get.mockResolvedValue({ data: { data: [{ ...employees[0], openRequests }], total: 1, page: 1, limit: 200 } });

    withOpen([unsettled, ...employees[0].openRequests]);
    renderRows([row({ employeeId: 'u-andi', employeeName: 'Andi' })]);
    const settled = await screen.findByText(/^Uang muka yang diselesaikan lewat pertanggungjawaban:/);
    expect(within(settled).getAllByRole('link').map((a) => a.textContent)).toEqual(['PB-202612-0001']);
    const apart = screen.getByText(/^Dibayar tanpa pertanggungjawaban:/);
    expect(within(apart).getAllByRole('link').map((a) => a.textContent)).toEqual(['PB-202501-0009']);
    expect(apart).toHaveTextContent('batalkan dan ulangi pembayarannya');

    cleanup();
    withOpen([unsettled]);
    renderRows([row({ employeeId: 'u-andi', employeeName: 'Andi' })]);
    expect(await screen.findByRole('link', { name: 'PB-202501-0009' })).toBeInTheDocument();
    expect(screen.queryByText(/diselesaikan lewat pertanggungjawaban/)).not.toBeInTheDocument();
  });

  it('counts an advance given in the same draft', async () => {
    renderRows([row({ employeeId: 'u-andi', employeeName: 'Andi' })], { inDraft: new Map([['r1', 100_000]]) });
    expect(await screen.findByText(/^Sisa kasbon Buku Kas Rp\s?600\.000, termasuk baris lain di draft ini$/)).toBeInTheDocument();
    expect(screen.queryByText('Di atas sisa kasbon Buku Kas karyawan ini.')).not.toBeInTheDocument();
  });

  it('offers the employee the description names, without choosing it', () => {
    const onEdit = renderRows([row({ suggestedEmployee: { id: 'u-andi', fullName: 'Andi' } })]);
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pakai Andi' }));
    expect(onEdit).toHaveBeenCalledWith('r1', { employeeId: 'u-andi' });
  });

  it('takes a row off its payment request', () => {
    const onEdit = renderRows([row({ employeeId: 'u-andi', employeeName: 'Andi', paymentRequestId: 'pr-1', paymentRequestNumber: 'PB-202612-0001' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Lepas baris 1 dari pengajuan' }));
    expect(onEdit).toHaveBeenCalledWith('r1', { paymentRequestId: null });
  });

  it('asks no employee of other rows', () => {
    renderRows([row({ txnType: 'pemasukan' })]);
    expect(screen.queryByRole('combobox', { name: 'Karyawan baris 1' })).not.toBeInTheDocument();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('employee of a posted row', { timeout: 20_000 }, () => {
  const posted = row({ journalEntryId: 'j-1', journalNumber: 'JV-1' });

  it('is set by a doc.cancel holder only', () => {
    const onAssign = vi.fn();
    renderRows([posted], { onAssign }, false);
    expect(screen.getByText('Karyawan belum dipilih')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tetapkan karyawan baris 1' }));
    expect(onAssign).toHaveBeenCalledWith(posted);
  });

  it('is read-only for everyone else', () => {
    renderRows([{ ...posted, employeeId: 'u-andi', employeeName: 'Andi' }], {}, false);
    expect(screen.getByText('Andi')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Tetapkan karyawan/ })).not.toBeInTheDocument();
  });

  const assignable = { id: 'r1', number: 'DKB-1 #1', description: 'Kasbon', amount: 500_000, day: '2026-12-10', employeeId: null };

  it('AssignEmployeeDialog sends the employee and closes', async () => {
    const onClose = vi.fn();
    wrap(<AssignEmployeeDialog row={assignable} onClose={onClose} />);
    expect(screen.getByRole('button', { name: 'Simpan' })).toBeDisabled();
    await pick(screen.getByRole('combobox'), /Andi/);
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(patch).toHaveBeenCalledWith('/cash-book-drafts/rows/r1/employee', { employeeId: 'u-andi' });
  });

  it('AssignEmployeeDialog keeps the refusal of the server on screen', async () => {
    patch.mockRejectedValue({ response: { data: { error: 'Kasbon ini sudah dikembalikan oleh Budi.' } } });
    const onClose = vi.fn();
    wrap(<AssignEmployeeDialog row={assignable} onClose={onClose} />);
    await pick(screen.getByRole('combobox'), /Andi/);
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Kasbon ini sudah dikembalikan oleh Budi.');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('AdvanceSpentDialog', { timeout: 20_000 }, () => {
  const renderSpent = (rows: DraftRow[] = []) => {
    const props = { onClose: vi.fn(), onAdded: vi.fn().mockResolvedValue(undefined) };
    wrap(<AdvanceSpentDialog open draftId="d-1" entryDate="2026-12-10" rows={rows} accountOptions={[{ value: 'a-bbm', label: '6.2 · BBM' }]} {...props} />);
    return props;
  };
  const fill = (name: RegExp, value: string) => fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });

  it('adds the whole advance back and the receipts out: 500 rb spent for 300 rb returns 200 rb', async () => {
    const { onClose, onAdded } = renderSpent();
    const dialog = screen.getByRole('dialog');
    await pick(within(dialog).getAllByRole('combobox')[0], /Andi/);
    expect(screen.getByRole('textbox', { name: /Kasbon yang diselesaikan/ })).toHaveValue('500.000');
    fill(/Total nota/, '300.000');
    fill(/Keterangan belanja/, 'Solar genset');
    expect(screen.getByRole('status')).toHaveTextContent(/Kas masuk Rp\s?200\.000/);
    await pick(within(dialog).getAllByRole('combobox')[1], /BBM/);
    fireEvent.click(screen.getByRole('button', { name: 'Tambah dua baris' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onAdded).toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith('/cash-book-drafts/d-1/rows', {
      rows: [
        { date: '2026-12-10', employeeId: 'u-andi', masuk: 500_000, txnType: 'terima_kasbon', confidence: 1, description: 'Kasbon dibelanjakan Andi' },
        { date: '2026-12-10', keluar: 300_000, txnType: 'pengeluaran', description: 'Solar genset', accountId: 'a-bbm', confidence: 1 },
      ],
    }, { idempotencyKey: expect.any(String) });
  });

  it('leaves out what the draft already returns, and warns above the rest', async () => {
    renderSpent([row({ employeeId: 'u-andi', amount: 200_000 })]);
    await pick(within(screen.getByRole('dialog')).getAllByRole('combobox')[0], /Andi/);
    const advance = screen.getByRole('textbox', { name: /Kasbon yang diselesaikan/ });
    expect(advance).toHaveValue('300.000');
    fireEvent.change(advance, { target: { value: '500.000' } });
    expect(screen.getByText('Di atas sisa kasbon Buku Kas karyawan ini.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Tambah dua baris' })).toBeDisabled();
  });
});
