import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get, post, put } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, post, put, delete: vi.fn(), defaults: {} } }));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));

import { toast } from 'sonner';
import { PaymentRequestForm } from './PaymentRequestForm';
import { PaymentRequestSettlementPage } from './PaymentRequestSettlement';
import type { PaymentRequestDetail, PrKind } from '@/components/payment-requests/payment-request';
import { advanceDetail } from '@/components/payment-requests/testFixtures';

const META = { me: null, lastPayee: null, openAdvances: { count: 0, amount: 0, overdueCount: 0, overdueAmount: 0, oldestDays: 0 }, overdueDays: 14 };

function open(path: string, detail: PaymentRequestDetail) {
  get.mockImplementation(async (url: string) => {
    if (url.endsWith('/meta')) return { data: META };
    return { data: url === '/payment-requests/pr-1' ? detail : [] };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/payment-requests/:id/edit" element={<PaymentRequestForm />} />
          <Route path="/payment-requests/:id/settlement" element={<PaymentRequestSettlementPage />} />
          <Route path="/payment-requests/:id" element={<p>Detail</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const base = advanceDetail();
const RECEIPT: PaymentRequestDetail['attachments'][number] = {
  id: 'att-1', scope: 'REQUEST', fileName: 'nota.pdf', mimeType: 'application/pdf', fileSize: 10, createdAt: '2026-09-25T03:00:00.000Z',
};
const draftOf = (kind: PrKind) => advanceDetail({
  ...(kind === 'VENDOR_PAYMENT' ? { payeeKind: 'VENDOR', party: { id: 'p-1', name: 'CV Angkut Jaya' }, payeeName: 'CV Angkut Jaya', vendorInvoiceNo: 'INV-77' } : {}),
  // A reimbursement is not submitted without its proof.
  ...(kind === 'REIMBURSEMENT' ? { attachments: [RECEIPT] } : {}),
  status: 'DRAFT', settlementStatus: null, journalEntry: null, type: { ...base.type, kind }, actions: { ...base.actions, edit: true, submit: true },
});
const dateField = (n: number) => screen.getByRole('textbox', { name: `Tanggal belanja baris ${n}` });
const typeDate = (n: number, value: string) => fireEvent.change(dateField(n), { target: { value } });
const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
const MISSING = 'Isi tanggal belanja baris 1 sebelum mengajukan.';

beforeEach(() => {
  [get, post, put].forEach((m) => m.mockReset());
  put.mockResolvedValue({ data: { id: 'pr-1' } });
  post.mockResolvedValue({ data: {} });
});

describe('expense date in the request form', () => {
  it.each(['REIMBURSEMENT', 'VENDOR_PAYMENT', 'OTHER'] as const)('%s without a date is refused in the form', async (kind) => {
    open('/payment-requests/pr-1/edit', draftOf(kind));
    await click('Ajukan');
    expect(screen.getByText(MISSING)).toBeInTheDocument();
    expect(dateField(1)).toBeInvalid();
    expect(put).not.toHaveBeenCalled();

    typeDate(1, '25/09/2026');
    await click('Ajukan');
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payment-requests/pr-1/submit'));
    expect(put.mock.calls[0]![1].lines[0].expenseDate).toBe('2026-09-25');
  });

  it('asks about a purchase date in the future (28)', async () => {
    open('/payment-requests/pr-1/edit', draftOf('REIMBURSEMENT'));
    await screen.findByRole('button', { name: 'Ajukan' });
    typeDate(1, '24/12/2097');
    await click('Ajukan');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/baris 1.*24 Des 2097/);
    expect(put).not.toHaveBeenCalled();
    await click('Sudah benar, simpan');
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payment-requests/pr-1/submit'));
  });

  it('saves a draft without a date', async () => {
    open('/payment-requests/pr-1/edit', draftOf('REIMBURSEMENT'));
    await click('Simpan Draft');
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(post).not.toHaveBeenCalled();
  });

  it('submits an advance without dates: it only plans the costs', async () => {
    open('/payment-requests/pr-1/edit', draftOf('CASH_ADVANCE'));
    await click('Ajukan');
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payment-requests/pr-1/submit'));
  });
});

describe('supplier invoice number', () => {
  it('is required to submit a vendor payment, and a possible duplicate is shown as a warning', async () => {
    open('/payment-requests/pr-1/edit', advanceDetail({
      ...draftOf('VENDOR_PAYMENT'), vendorInvoiceNo: null, lines: [{ ...base.lines[0]!, expenseDate: '2026-09-25T00:00:00.000Z' }],
    }));
    post.mockResolvedValue({ data: { warnings: ['Mungkin tagihan ganda'] } });
    await click('Ajukan');
    expect(screen.getByText('Isi nomor tagihan Supplier.')).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole('textbox', { name: /Nomor tagihan Supplier/ }), { target: { value: ' INV-78 ' } });
    await click('Ajukan');
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Mungkin tagihan ganda'));
    expect(put.mock.calls[0]![1]).toMatchObject({ payeeKind: 'VENDOR', partyId: 'p-1', vendorInvoiceNo: 'INV-78' });
  });

  it('a vendor payment to an employee is refused in the form', async () => {
    open('/payment-requests/pr-1/edit', advanceDetail({ ...draftOf('VENDOR_PAYMENT'), payeeKind: 'EMPLOYEE', party: null }));
    await click('Ajukan');
    expect(screen.getByText('Pembayaran Supplier harus dibayarkan ke Supplier.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /Nomor tagihan Supplier/ })).not.toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('expense date in the settlement', () => {
  const fill = (n: number, description: string, amount: string) => {
    fireEvent.change(screen.getByRole('textbox', { name: `Uraian baris ${n}` }), { target: { value: description } });
    fireEvent.change(screen.getByLabelText(`Nominal baris ${n}`), { target: { value: amount } });
  };

  it('is required to submit, and an added line starts with the date of the line before it', async () => {
    open('/payment-requests/pr-1/settlement', base);
    await screen.findByRole('button', { name: 'Ajukan' });
    fill(1, 'Hotel', '3000000');
    await click('Ajukan');
    expect(screen.getByText(MISSING)).toBeInTheDocument();
    expect(put).not.toHaveBeenCalled();

    typeDate(1, '22/12/2026');
    await click('Tambah baris');
    expect(dateField(2)).toHaveValue('22/12/2026');
    fill(2, 'Bensin', '2000000');
    await click('Ajukan');
    await waitFor(() => expect(post).toHaveBeenCalledWith('/payment-requests/pr-1/settlement/submit'));
    expect(put.mock.calls[0]![1].lines.map((l: { expenseDate: string }) => l.expenseDate)).toEqual(['2026-12-22', '2026-12-22']);
  });

  it('a trip starts from its plan and still needs the dates', async () => {
    open('/payment-requests/pr-1/settlement', advanceDetail({ type: { ...base.type, kind: 'TRAVEL' } }));
    await click('Ajukan');
    expect(screen.getByText(MISSING)).toBeInTheDocument();
    typeDate(1, '23/12/2026');
    await click('Transportasi');
    expect(dateField(2)).toHaveValue('23/12/2026');
  });
});
