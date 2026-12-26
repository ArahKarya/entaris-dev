/** The "Invoice Pembelian" mode of a supplier payment request: choosing the invoice, and reopening the draft. */
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get, post, put, can } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), can: vi.fn((_module: string) => true) }));
vi.mock('@/lib/permissions', async (original) => ({ ...(await original<object>()), can }));
vi.mock('@/lib/api', () => ({ default: { get, post, put, delete: vi.fn(), defaults: {} } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { PaymentRequestForm } from './PaymentRequestForm';
import { advanceDetail, invoicePayment } from '@/components/payment-requests/testFixtures';

const LIST = '/payment-requests';
const META = { me: null, lastPayee: null, openAdvances: { count: 0, amount: 0, overdueCount: 0, overdueAmount: 0, oldestDays: 0 }, overdueDays: 14 };
const TYPE = invoicePayment.type!;
const OPEN = invoicePayment.purchaseInvoice!;
const INVOICES = [
  OPEN,
  { ...OPEN, id: 'pi-2', invoiceNumber: 'PI-202609-0004', status: 'Paid', outstanding: '0.00' },
  { ...OPEN, id: 'pi-3', invoiceNumber: 'PI-202609-0005', status: 'Cancelled' },
];
const SLOW = 30_000;

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  [get, post, put].forEach((m) => m.mockReset());
  can.mockReturnValue(true);
  const draft = advanceDetail({ ...invoicePayment, status: 'DRAFT', actions: { ...advanceDetail().actions, edit: true, submit: true } });
  get.mockImplementation(async (url: string) => {
    if (url === `${LIST}/meta`) return { data: META };
    if (url === `${LIST}/pr-1`) return { data: draft };
    if (url === '/payment-request-types') return { data: [TYPE] };
    if (url === '/purchase/invoices') return { data: { data: INVOICES } };
    if (url.startsWith('/parties')) return { data: { data: [{ id: 'p-1', name: 'CV Angkut Jaya', partyType: 'Supplier', isActive: true }], total: 1 } };
    return { data: [] };
  });
  post.mockResolvedValue({ data: { id: 'pr-1' } });
  put.mockResolvedValue({ data: { id: 'pr-1' } });
});

function open(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={`${LIST}/new`} element={<PaymentRequestForm />} />
          <Route path={`${LIST}/:id/edit`} element={<PaymentRequestForm />} />
          <Route path={`${LIST}/:id`} element={<p>Detail</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
async function pick(combobox: RegExp, option: RegExp) {
  fireEvent.click(await screen.findByRole('combobox', { name: combobox }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Ajukan' }));

it('pays an open invoice of the Supplier: no lines or bill number, the amount starts at what is left', async () => {
  open(`${LIST}/new`);
  await pick(/Jenis/, new RegExp(TYPE.name));
  await pick(/^Supplier/, /CV Angkut Jaya/);
  fireEvent.click(screen.getByRole('button', { name: 'Invoice Pembelian' }));
  expect(screen.queryByRole('textbox', { name: /Nomor tagihan Supplier/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('textbox', { name: /Uraian baris 1/ })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: /Keperluan/ }), { target: { value: 'Bayar jasa angkut' } });

  submit();
  expect(await screen.findByText('Pilih Invoice yang dibayar.')).toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('combobox', { name: /Invoice yang dibayar/ }));
  await screen.findByRole('option', { name: /PI-202609-0003/ });
  expect(screen.queryByRole('option', { name: /PI-202609-000[45]/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('option', { name: /PI-202609-0003/ }));
  const amount = screen.getByRole('textbox', { name: /Nominal dibayar/ });
  expect(amount).toHaveValue('5.000.000');
  fireEvent.change(amount, { target: { value: '6000000' } });
  expect(screen.getByText('Nominal melebihi sisa Invoice.')).toBeInTheDocument();
  fireEvent.change(amount, { target: { value: '2000000' } });

  submit();
  expect(await screen.findByText('Detail')).toBeInTheDocument();
  expect(post).toHaveBeenCalledWith(LIST, expect.objectContaining({
    partyId: 'p-1', purchaseInvoiceId: 'pi-1', invoiceAmount: 2_000_000, vendorInvoiceNo: null, lines: [],
  }), { idempotencyKey: expect.any(String) });
}, SLOW);

it('a draft reopens on its invoice and can go back to expense lines', async () => {
  open(`${LIST}/pr-1/edit`);
  expect(await screen.findByRole('textbox', { name: /Nominal dibayar/ })).toHaveValue('2.000.000');
  fireEvent.click(screen.getByRole('button', { name: 'Biaya baru' }));
  expect(screen.getByRole('textbox', { name: /Uraian baris 1/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Simpan Draft' }));
  await waitFor(() => expect(put).toHaveBeenCalledWith(`${LIST}/pr-1`, expect.objectContaining({ purchaseInvoiceId: null, invoiceAmount: null })));
}, SLOW);

it('is not offered to a user who may not see purchase invoices', async () => {
  can.mockImplementation((module) => module !== 'purchase_invoice');
  open(`${LIST}/new`);
  await pick(/Jenis/, new RegExp(TYPE.name));
  expect(screen.getByRole('textbox', { name: /Nomor tagihan Supplier/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Invoice Pembelian' })).not.toBeInTheDocument();
}, SLOW);
