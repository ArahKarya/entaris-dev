import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(async () => ({ data: {} })) }));
vi.mock('@/lib/api', () => ({ default: { get, post, defaults: {} } }));

import i18n from '@/i18n';
import { PaymentRequestDetailPage } from './PaymentRequestDetail';
import type { PaymentRequestDetail } from '@/components/payment-requests/payment-request';
import { accruedReimbursement, advanceDetail, duplicateVendorBill, invoicePayment, settledInTwoMonths } from '@/components/payment-requests/testFixtures';

function open(over: Partial<PaymentRequestDetail>) {
  get.mockImplementation(async (url: string) => ({ data: url === '/payment-requests/pr-1' ? advanceDetail(over) : {} }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/payment-requests/pr-1']}>
        <Routes>
          <Route path="/payment-requests/:id" element={<PaymentRequestDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it('lists the payment journal and every settlement journal', async () => {
  open(settledInTwoMonths);
  expect(await screen.findByText('Jurnal terkait')).toBeInTheDocument();
  expect(screen.getByText('Pembayaran · 20 Des 2026')).toBeInTheDocument();
  expect(screen.getByText('Pertanggungjawaban · 01 Jan 2027 · tanggal asal 31 Des 2026')).toBeInTheDocument();
  expect(screen.getByText('Pertanggungjawaban · 10 Jan 2027')).toBeInTheDocument();
});

it('a booked reimbursement shows its accrual journal and is cancelled with a reason', async () => {
  open({ ...accruedReimbursement, actions: { ...advanceDetail().actions, cancel: true } });
  expect(await screen.findByText('Akrual beban · 30 Sep 2026')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Batalkan Pengajuan' }));
  expect(screen.getByText(/Jurnalnya ikut dibatalkan/)).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Nota ganda' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ya, Batalkan' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/payment-requests/pr-1/cancel', { reason: 'Nota ganda' }));
});

it('shows the warning that the expense is booked on payment', async () => {
  open({ ...accruedReimbursement, accrual: null, journals: [], warnings: ['Beban dibukukan pada tanggal bayar.'] });
  expect(await screen.findByText('Beban dibukukan pada tanggal bayar.')).toBeInTheDocument();
});

it('Finance approves a possible duplicate bill only with a reason, sent with the invoices shown', async () => {
  open({ ...duplicateVendorBill, status: 'PENDING_FINANCE', actions: { ...advanceDetail().actions, decide: true, step: 'FINANCE' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Setujui' }));
  const dialog = within(screen.getByRole('alertdialog'));
  expect(dialog.getByText(/PI-202609-0003 · 20 Sep 2026/)).toBeInTheDocument();
  post.mockClear();
  fireEvent.click(dialog.getByRole('button', { name: 'Setujui' }));
  expect(post).not.toHaveBeenCalled();
  fireEvent.change(dialog.getByRole('textbox', { name: /Alasan ini tagihan yang berbeda/ }), { target: { value: 'Rit kedua' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Setujui' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/payment-requests/pr-1/approve', {
    lineAccounts: [], note: null, duplicateReason: 'Rit kedua', duplicateInvoices: ['PI-202609-0003'],
  }));
});

it('shows the purchase invoice instead of expense lines, and its Payment once paid', async () => {
  open({
    ...invoicePayment, status: 'PAID', paymentDate: '2026-10-05T00:00:00.000Z', payment: { id: 'pay-1', paymentNumber: 'PAY-202610-0007' },
    journalEntry: { id: 'je-9', entryNumber: 'JV-PAY-202610-0007', status: 'Submitted' }, actions: { ...advanceDetail().actions, cancelPayment: true },
  });
  expect(await screen.findByText('PI-202609-0003')).toBeInTheDocument();
  expect(screen.queryByText('Rincian biaya')).not.toBeInTheDocument();
  expect(screen.getByText('PAY-202610-0007')).toBeInTheDocument();
  expect(screen.getByText('Pembayaran · 05 Okt 2026')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Batalkan Pembayaran' }));
  expect(screen.getByText(/sisa Invoice Pembelian kembali/)).toBeInTheDocument();
});

describe('the read after an action fails', () => {
  const financeStep = { status: 'PENDING_FINANCE' as const, actions: { ...advanceDetail().actions, decide: true, step: 'FINANCE' as const } };
  const approved = { status: 'APPROVED' as const, actions: { ...advanceDetail().actions, pay: true, cancel: true } };
  const refused = (status: number) => Object.assign(new Error('refused'), { response: { status, data: {} } });
  const readFails = (error: Error) => get.mockImplementation(async () => { throw error; });
  const readAnswers = () => get.mockImplementation(async (url: string) => ({ data: url === '/payment-requests/pr-1' ? advanceDetail(approved) : {} }));

  async function approveThenFail(error: Error) {
    open(financeStep);
    const approve = await screen.findByRole('button', { name: 'Setujui' });
    post.mockImplementationOnce(async () => {
      readFails(error);
      return { data: { status: 'APPROVED' } };
    });
    fireEvent.click(approve);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Setujui' }));
    return screen.findByRole('alert');
  }

  afterEach(async () => { await i18n.changeLanguage('id'); });

  it('says so, keeps the buttons hidden, and brings them back after "Coba lagi"', async () => {
    const notice = await approveThenFail(new Error('Network Error'));
    expect(notice).toHaveTextContent('Data terbaru pengajuan belum dimuat');
    expect(notice).toHaveTextContent('Periksa koneksi lalu coba lagi.');
    expect(screen.getByText('Siap Dibayar')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bayar' })).not.toBeInTheDocument();

    const readsBefore = get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' }));
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Coba lagi' })).toBeEnabled());

    readAnswers();
    // A new press, not the second half of a double click.
    fireEvent.click(document.body);
    fireEvent.click(screen.getByRole('button', { name: 'Coba lagi' }));
    expect(await screen.findByRole('button', { name: 'Bayar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Batalkan Pengajuan' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('names lost access instead of the connection on a 404', async () => {
    const notice = await approveThenFail(refused(404));
    expect(notice).toHaveTextContent('Pengajuan ini tidak ada atau Anda tidak memiliki akses.');
    expect(notice).not.toHaveTextContent('Periksa koneksi');
  });

  it('is written in English too', async () => {
    await approveThenFail(refused(500));
    await act(async () => { await i18n.changeLanguage('en'); });
    expect(screen.getByRole('alert')).toHaveTextContent('The latest request data is not loaded yet');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
