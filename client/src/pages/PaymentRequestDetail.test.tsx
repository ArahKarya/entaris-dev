import { expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/lib/api', () => ({ default: { get, defaults: {} } }));

import { PaymentRequestDetailPage } from './PaymentRequestDetail';
import { advanceDetail, settledInTwoMonths } from '@/components/payment-requests/testFixtures';

it('lists the payment journal and every settlement journal', async () => {
  get.mockImplementation(async (url: string) => ({ data: url === '/payment-requests/pr-1' ? advanceDetail(settledInTwoMonths) : {} }));
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={['/payment-requests/pr-1']}>
        <Routes>
          <Route path="/payment-requests/:id" element={<PaymentRequestDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText('Jurnal terkait')).toBeInTheDocument();
  expect(screen.getByText('Pembayaran · 20 Des 2026')).toBeInTheDocument();
  expect(screen.getByText('Pertanggungjawaban · 01 Jan 2027 · tanggal asal 31 Des 2026')).toBeInTheDocument();
  expect(screen.getByText('Pertanggungjawaban · 10 Jan 2027')).toBeInTheDocument();
});
