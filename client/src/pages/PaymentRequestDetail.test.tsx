import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(async () => ({ data: {} })) }));
vi.mock('@/lib/api', () => ({ default: { get, post, defaults: {} } }));

import { PaymentRequestDetailPage } from './PaymentRequestDetail';
import type { PaymentRequestDetail } from '@/components/payment-requests/payment-request';
import { accruedReimbursement, advanceDetail, settledInTwoMonths } from '@/components/payment-requests/testFixtures';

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
