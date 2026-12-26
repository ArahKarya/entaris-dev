// Audit 25: Batal beside Simpan threw the typed notes, terms and due date away without a question.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get, put } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put, delete: vi.fn() } }));
// The real link needs a browser build of react-pdf.
vi.mock('@react-pdf/renderer', async (original) => ({ ...(await original<object>()), PDFDownloadLink: () => null }));

import { AppRouter } from '@/app/UnsavedChangesGate';
import InvoiceDetailDrawer from './InvoiceDetailDrawer';

const INVOICE = {
  id: 'i1', invoiceNumber: 'INV-1', date: '2026-10-01T00:00:00.000Z', dueDate: '2026-10-31T00:00:00.000Z', status: 'Unpaid',
  notes: 'Catatan lama', terms: '', grandTotal: 1000, outstanding: 1000, items: [], customer: { id: 'p1', name: 'PT A' },
};

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  put.mockReset();
  put.mockResolvedValue({ data: {} });
  vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'user' ? JSON.stringify({ id: 'u1', role: 'Admin', isSuperAdmin: true }) : null), setItem: vi.fn(), removeItem: vi.fn() });
  get.mockImplementation(async (url: string) => ({ data: url === '/sales/invoices/i1' ? INVOICE : [] }));
});

it('asks on Batal only when the edit changed something', async () => {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AppRouter><InvoiceDetailDrawer type="sales" invoiceId="i1" onClose={vi.fn()} /></AppRouter>
    </QueryClientProvider>,
  );
  const edit = () => screen.findByRole('button', { name: /^(Edit|Ubah)/ });
  const cancel = () => fireEvent.click(screen.getByRole('button', { name: 'Batal' }));
  fireEvent.click(await edit());
  await screen.findByDisplayValue('Catatan lama');
  cancel();
  await waitFor(() => expect(screen.queryByDisplayValue('Catatan lama')).not.toBeInTheDocument());

  fireEvent.click(await edit());
  fireEvent.change(await screen.findByDisplayValue('Catatan lama'), { target: { value: 'Catatan baru' } });
  cancel();
  fireEvent.click(await screen.findByRole('button', { name: 'Kembali mengisi' }));
  expect(screen.getByDisplayValue('Catatan baru')).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText('Buang perubahan?')).not.toBeInTheDocument());
  cancel();
  fireEvent.click(await screen.findByRole('button', { name: 'Buang perubahan' }));
  await waitFor(() => expect(screen.queryByDisplayValue('Catatan baru')).not.toBeInTheDocument());
}, 20_000);

it('51: an unpaid sales Invoice offers to receive the payment, a cancelled one does not', async () => {
  const show = () => render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AppRouter><InvoiceDetailDrawer type="sales" invoiceId="i1" onClose={vi.fn()} /></AppRouter>
    </QueryClientProvider>,
  );
  const { unmount } = show();
  fireEvent.click(await screen.findByRole('button', { name: 'Terima Pembayaran' }));
  await waitFor(() => expect(screen.getAllByRole('dialog').length).toBeGreaterThan(0));
  await screen.findByDisplayValue('1.000');
  unmount();
  get.mockImplementation(async (url: string) => ({ data: url === '/sales/invoices/i1' ? { ...INVOICE, status: 'Cancelled' } : [] }));
  show();
  await screen.findByText('INV-1');
  expect(screen.queryByRole('button', { name: 'Terima Pembayaran' })).not.toBeInTheDocument();
}, 20_000);

describe('due date and term of a saved Invoice (28)', { timeout: 20_000 }, () => {
  const openEdit = async (over: object) => {
    get.mockImplementation(async (url: string) => ({ data: url === '/sales/invoices/i1' ? { ...INVOICE, ...over } : [] }));
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AppRouter><InvoiceDetailDrawer type="sales" invoiceId="i1" onClose={vi.fn()} /></AppRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /^(Edit|Ubah)/ }));
  };
  const due = () => screen.getByLabelText('Jatuh Tempo');
  const setDue = (value: string) => fireEvent.change(due(), { target: { value } });
  const save = () => screen.getByRole('button', { name: /^Simpan/ });

  it('a "Net" term follows the new due date and is saved with it', async () => {
    await openEdit({ terms: 'Net 30' });
    setDue('15/11/2026');
    expect(screen.getByDisplayValue('Net 45')).toBeInTheDocument();
    setDue('01/10/2026');
    expect(screen.getByDisplayValue('Cash')).toBeInTheDocument();
    setDue('15/11/2026');
    fireEvent.click(save());
    await waitFor(() => expect(put).toHaveBeenCalledWith('/sales/invoices/i1', { notes: 'Catatan lama', dueDate: '2026-11-15', terms: 'Net 45' }));
  });

  it('a term in own words stays', async () => {
    await openEdit({ terms: '30 hari setelah BAST' });
    setDue('15/11/2026');
    expect(screen.getByDisplayValue('30 hari setelah BAST')).toBeInTheDocument();
  });

  it('a due date before the Invoice date is refused on the field', async () => {
    await openEdit({ terms: 'Net 30' });
    setDue('30/09/2026');
    expect(due()).toHaveAccessibleDescription('Jatuh tempo tidak boleh sebelum tanggal Invoice.');
    expect(screen.getByDisplayValue('Net 30')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('a due date stored before the Invoice date does not stop another edit', async () => {
    await openEdit({ dueDate: '2026-09-01T00:00:00.000Z' });
    fireEvent.change(await screen.findByDisplayValue('Catatan lama'), { target: { value: 'Catatan baru' } });
    fireEvent.click(save());
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  });

  it('a due date more than a year away is asked about', async () => {
    await openEdit({ terms: 'Net 30' });
    setDue('31/10/2028');
    fireEvent.click(save());
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Jatuh Tempo 31 Okt 2028 lebih dari setahun setelah 01 Okt 2026.');
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sudah benar, simpan' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
  });
});
