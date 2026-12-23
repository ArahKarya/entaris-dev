import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(async () => ({ data: {} })) }));
vi.mock('@/lib/api', () => ({ default: { get, post, defaults: {} } }));

import { PaymentRequestDetailPage } from './PaymentRequestDetail';
import type { PaymentRequestDetail } from '@/components/payment-requests/payment-request';
import { accruedReimbursement, advanceDetail, duplicateVendorBill, settledInTwoMonths } from '@/components/payment-requests/testFixtures';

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
