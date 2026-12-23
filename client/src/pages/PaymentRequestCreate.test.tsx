import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put, delete: vi.fn(), defaults: {} } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { PaymentRequestForm } from './PaymentRequestForm';
import { advanceDetail, duplicateVendorBill } from '@/components/payment-requests/testFixtures';

const LIST = '/payment-requests';
const ATTACHMENTS = `${LIST}/pr-1/attachments`;
const SUBMIT = `${LIST}/pr-1/submit`;
const META = { me: null, lastPayee: null, openAdvances: { count: 0, amount: 0, overdueCount: 0, overdueAmount: 0, oldestDays: 0 }, overdueDays: 14 };
const TYPE = { ...duplicateVendorBill.type!, requiresAttachment: true };
const FILE = new File(['tagihan'], 'inv-9.pdf', { type: 'application/pdf' });

/** Filling the whole form by role takes seconds on a busy machine. */
const SLOW = 30_000;

/** Steps that fail on their first call. */
const failing = new Set<string>();
let uploaded = false;

const draft = () => advanceDetail({
  ...duplicateVendorBill, type: TYPE, status: 'DRAFT', vendorInvoiceNo: 'INV-9', actions: { ...advanceDetail().actions, edit: true, submit: true },
  attachments: uploaded ? [{ id: 'att-1', fileName: FILE.name, mimeType: FILE.type, fileSize: FILE.size, scope: 'REQUEST', createdAt: '2026-12-18T03:00:00.000Z' }] : [],
});

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

beforeEach(() => {
  [get, post, put].forEach((m) => m.mockReset());
  failing.clear();
  uploaded = false;
  get.mockImplementation(async (url: string) => {
    if (url === `${LIST}/meta`) return { data: META };
    if (url === `${LIST}/pr-1`) return { data: draft() };
    if (url === '/payment-request-types') return { data: [TYPE] };
    if (url.startsWith('/parties')) return { data: { data: [{ id: 'p-1', name: 'CV Angkut Jaya', partyType: 'Supplier', isActive: true }], total: 1 } };
    return { data: [] };
  });
  post.mockImplementation(async (url: string) => {
    if (failing.delete(url)) throw Object.assign(new Error('gagal'), { response: { status: 400, data: { error: 'Langkah ini gagal' } } });
    if (url === ATTACHMENTS) uploaded = true;
    return { data: { id: 'pr-1' } };
  });
  put.mockResolvedValue({ data: { id: 'pr-1' } });
});

async function pick(combobox: RegExp, option: string) {
  fireEvent.click(await screen.findByRole('combobox', { name: combobox }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
}
const type = (name: RegExp, value: string) => fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Ajukan' }));
const callsTo = (url: string) => post.mock.calls.filter(([u]) => u === url).length;

async function fillNewVendorPayment() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`${LIST}/new`]}>
        <Routes>
          <Route path={`${LIST}/new`} element={<PaymentRequestForm />} />
          <Route path={`${LIST}/:id`} element={<p>Detail</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await pick(/Jenis/, TYPE.name);
  await pick(/^Supplier/, 'CV Angkut Jaya');
  type(/Keperluan/, 'Jasa angkut');
  type(/Nomor tagihan Supplier/, 'INV-9');
  type(/Uraian baris 1/, 'Jasa angkut');
  fireEvent.change(screen.getByLabelText('Nominal baris 1'), { target: { value: '5000000' } });
  type(/Tanggal belanja baris 1/, '25/09/2026');
  fireEvent.change(screen.getByLabelText('Pilih file lampiran'), { target: { files: [FILE] } });
}

describe('a new request that was saved but not submitted', () => {
  it.each([
    ['the submit', SUBMIT, 1],
    ['the attachment upload', ATTACHMENTS, 2],
  ])('%s fails: the retry updates the same draft, which already holds the invoice number', async (_label, step, uploads) => {
    failing.add(step);
    await fillNewVendorPayment();
    submit();
    expect(await screen.findByText('Langkah ini gagal')).toBeInTheDocument();
    expect(await screen.findByText(/PP-202612-0001/)).toBeInTheDocument();
    if (uploaded) await screen.findByRole('link', { name: FILE.name });

    submit();
    expect(await screen.findByText('Detail')).toBeInTheDocument();
    expect(callsTo(LIST)).toBe(1);
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect(put).toHaveBeenCalledWith(`${LIST}/pr-1`, expect.objectContaining({ partyId: 'p-1', vendorInvoiceNo: 'INV-9' }));
    expect(callsTo(ATTACHMENTS)).toBe(uploads);
  }, SLOW);

  it('the first save itself fails: there is no draft yet, so the retry creates it', async () => {
    failing.add(LIST);
    await fillNewVendorPayment();
    submit();
    expect(await screen.findByText('Langkah ini gagal')).toBeInTheDocument();
    submit();
    expect(await screen.findByText('Detail')).toBeInTheDocument();
    expect(callsTo(LIST)).toBe(2);
    expect(put).not.toHaveBeenCalled();
  }, SLOW);
});
