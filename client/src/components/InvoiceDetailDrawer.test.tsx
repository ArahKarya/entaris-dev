// Audit 25: Batal beside Simpan threw the typed notes, terms and due date away without a question.
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post: vi.fn(), put: vi.fn(), delete: vi.fn() } }));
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
